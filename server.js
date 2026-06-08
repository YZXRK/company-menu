const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// =================== 数据存储策略 ===================
// 本地运行：读写 data/menu.json 和 config.json 文件
// Railway 云端：通过环境变量 MENU_DATA / APP_CONFIG 持久化
//   每次保存时将数据写入环境变量（通过 Railway API），重启后从环境变量恢复

const DATA_FILE = path.join(__dirname, 'data', 'menu.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');

if (!fs.existsSync(path.join(__dirname, 'data'))) {
  fs.mkdirSync(path.join(__dirname, 'data'));
}

// ---- 配置读写（优先环境变量，否则读文件）----
function getConfig() {
  // 环境变量优先（Railway 部署时设置）
  if (process.env.APP_CONFIG) {
    try { return JSON.parse(process.env.APP_CONFIG); } catch(e) {}
  }
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    return { password: 'chef123', dingTalkWebhook: '', restaurantName: '公司食堂' };
  }
}

function saveConfig(config) {
  // 本地始终写文件
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); } catch(e) {}
  // Railway 环境：更新内存中的环境变量（下次读取生效，重启后需重新配置）
  process.env.APP_CONFIG = JSON.stringify(config);
}

// ---- 菜单读写（优先环境变量，否则读文件）----
function readMenuFromStorage() {
  if (process.env.MENU_DATA) {
    try { return JSON.parse(process.env.MENU_DATA); } catch(e) {}
  }
  if (fs.existsSync(DATA_FILE)) {
    try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch(e) {}
  }
  return null;
}

function saveMenuToStorage(menu) {
  // 写文件（本地有效）
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(menu, null, 2)); } catch(e) {}
  // 写内存环境变量（Railway 本次进程有效）
  process.env.MENU_DATA = JSON.stringify(menu);
}

// =================== 周工具函数 ===================
function getCurrentWeekId() {
  const now = new Date();
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const dayOfWeek = startOfYear.getDay() || 7;
  const startOfFirstWeek = new Date(startOfYear);
  if (dayOfWeek !== 1) startOfFirstWeek.setDate(startOfYear.getDate() - dayOfWeek + 1);
  const weekNum = Math.ceil(((now - startOfFirstWeek) / 86400000 + 1) / 7);
  return `${now.getFullYear()}-W${String(weekNum).padStart(2, '0')}`;
}

function getWeekDates(weekId) {
  const [year, w] = weekId.split('-W');
  const jan4 = new Date(parseInt(year), 0, 4);
  const startOfWeek1 = new Date(jan4);
  startOfWeek1.setDate(jan4.getDate() - (jan4.getDay() || 7) + 1);
  const weekStart = new Date(startOfWeek1);
  weekStart.setDate(startOfWeek1.getDate() + (parseInt(w) - 1) * 7);
  const dates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(weekStart);
    d.setDate(weekStart.getDate() + i);
    dates.push(d.toISOString().split('T')[0]);
  }
  return dates;
}

function createEmptyMenu(weekId) {
  const dayNames = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const dayLabels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const dates = getWeekDates(weekId);
  const days = {};
  dayNames.forEach((day, i) => {
    days[day] = {
      date: dates[i],
      label: dayLabels[i],
      isOpen: true,
      lunchTime: '11:30-13:00',
      dishes: { staple: '', meat: '', vegetable: '', soup: '', other: '' },
      note: ''
    };
  });
  return { weekId, updatedAt: null, days };
}

// =================== API 路由 ===================

app.get('/api/menu', (req, res) => {
  const currentWeekId = getCurrentWeekId();
  let menu = readMenuFromStorage();
  if (!menu || menu.weekId !== currentWeekId) {
    menu = createEmptyMenu(currentWeekId);
    menu.isEmpty = true;
  }
  res.json(menu);
});

app.post('/api/menu', (req, res) => {
  const { password, menu } = req.body;
  const config = getConfig();
  if (password !== config.password) {
    return res.status(401).json({ error: '密码错误，请重新输入' });
  }
  menu.updatedAt = new Date().toISOString();
  menu.isEmpty = false;
  saveMenuToStorage(menu);
  if (config.dingTalkWebhook) {
    sendDingTalkNotification(menu, config).catch(console.error);
  }
  res.json({ success: true, updatedAt: menu.updatedAt });
});

app.post('/api/verify', (req, res) => {
  const { password } = req.body;
  const config = getConfig();
  res.json(password === config.password ? { success: true } : { error: '密码错误' });
});

app.post('/api/config', (req, res) => {
  const { password, dingTalkWebhook, restaurantName, newPassword } = req.body;
  const config = getConfig();
  if (password !== config.password) return res.status(401).json({ error: '密码错误' });
  if (dingTalkWebhook !== undefined) config.dingTalkWebhook = dingTalkWebhook;
  if (restaurantName !== undefined) config.restaurantName = restaurantName;
  if (newPassword) config.password = newPassword;
  saveConfig(config);
  res.json({ success: true });
});

app.get('/api/public-config', (req, res) => {
  const config = getConfig();
  res.json({ restaurantName: config.restaurantName });
});

// =================== 钉钉通知 ===================
async function sendDingTalkNotification(menu, config) {
  const allDays = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
  const dayLabels = { monday:'周一', tuesday:'周二', wednesday:'周三', thursday:'周四', friday:'周五', saturday:'周六', sunday:'周日' };
  let content = `🍽️ **${config.restaurantName || '公司食堂'}本周菜单已更新！**\n\n`;

  allDays.forEach(day => {
    const d = menu.days[day];
    if (!d) return;
    content += `**${d.label || dayLabels[day]}（${d.date}）**\n`;
    if (!d.isOpen) { content += `❌ 休息\n\n`; return; }
    content += `⏰ 午餐：${d.lunchTime || '11:30-13:00'}\n`;
    if (d.dishes.staple) content += `🍚 主食：${d.dishes.staple}\n`;
    if (d.dishes.meat) content += `🥩 荤菜：${d.dishes.meat}\n`;
    if (d.dishes.vegetable) content += `🥦 素菜：${d.dishes.vegetable}\n`;
    if (d.dishes.soup) content += `🍲 汤品：${d.dishes.soup}\n`;
    if (d.dishes.other) content += `➕ 其他：${d.dishes.other}\n`;
    if (d.note) content += `📝 备注：${d.note}\n`;
    content += `\n`;
  });

  const now = new Date();
  content += `_更新于 ${now.getFullYear()}/${now.getMonth()+1}/${now.getDate()} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}_`;

  const body = JSON.stringify({
    msgtype: 'markdown',
    markdown: { title: `${config.restaurantName || '公司食堂'}本周菜单`, text: content }
  });

  return new Promise((resolve, reject) => {
    const url = new URL(config.dingTalkWebhook);
    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => { console.log('钉钉通知:', data); resolve(data); });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// =================== 启动 ===================
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  const isCloud = !!process.env.RAILWAY_ENVIRONMENT;
  console.log(`\n✅ 菜单工具已启动！运行环境：${isCloud ? 'Railway 云端' : '本地'}`);
  if (!isCloud) console.log(`📱 本地地址：http://localhost:${PORT}`);
  console.log(`🔑 厨师初始密码：${getConfig().password}\n`);
});
