const $ = id => document.getElementById(id)
const dialog = document.querySelector('dialog')
const ticket = location.hash.slice(1)
history.replaceState(null, '', '/')
const pages = {
  home:'站点概览', stats:'使用统计', monitor:'服务器监控',
  members:'成员管理', invites:'邀请管理', sessions:'登录会话', audit:'操作日志', settings:'站点设置',
}
const paths = {
  home:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  stats:'M4 4v16h17M9 15v-4m5 4V5m5 10V8',
  monitor:'M3 3h18v7H3zM3 14h18v7H3zM7 6.5h1m-1 11h1',
  members:'M8 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM1 21a7 6 0 0 1 14 0M16 5a4 4 0 0 1 0 8m2 3q4 1 4 5',
  invites:'M2 5h20v14H2zM2 6l10 8 10-8',
  sessions:'M2 4h20v13H2zM12 17v4m-5 0h10',
  audit:'M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h4',
  settings:'M3 6h5m4 0h9M3 12h10m4 0h4M3 18h2m4 0h12M8 4h4v4H8zM13 10h4v4h-4zM5 16h4v4H5z',
  refresh:'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  play:'M6 4l13 8-13 8z',
  download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  add:'M12 4v16M4 12h16',
  pulse:'M2 12h5l3-8 4 16 3-8h5',
}
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`
const escapeHTML = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const fmt = (v = 0) => Number(v).toLocaleString('zh-CN')
const bytes = n => {
  const i = Math.min(4, Math.max(0,Math.floor(Math.log(Math.max(n || 0,1))/Math.log(1024))))
  return +(n / 1024 ** i || 0).toFixed(2) + ' ' + ['B','KB','MB','GB','TB'][i]
}
const date = time => time ? new Date(time).toLocaleString('zh-CN',{ timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false }) : '—'
const duration = seconds => seconds >= 86400 ? Math.floor(seconds / 86400) + ' 天 ' + Math.floor(seconds % 86400 / 3600) + ' 小时'
  : seconds >= 3600 ? Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟' : Math.floor(seconds / 60) + ' 分钟'
const pill = (text, tone='') => `<span class="pill ${tone}">${escapeHTML(text)}</span>`
const button = (op, text, value='', cls='', symbol='') => `<button data-op="${op}" data-value="${escapeHTML(value)}" class="${cls}">${symbol ? icon(symbol) : ''}${text}</button>`
const go = (key, text='查看全部 →') => button('go',text,key,'plain')
const empty = text => `<p class="empty">${text}</p>`
const card = (title, value, hint, name) => `<article class="card"><div class="row">${title}${icon(name)}</div><b>${value}</b><small>${hint}</small></article>`
const item = (title, right, note='', symbol='') => `<div class="item">${symbol ? icon(symbol) : ''}<div><strong>${escapeHTML(title)}</strong><small>${escapeHTML(note)}</small></div>${right}</div>`
const section = (title, html, action='') => `<section><div class="row"><h2>${title}</h2>${action}</div>${html}</section>`
const options = (choices, current) => Object.entries(choices).map(([key,label]) =>
  `<option value="${escapeHTML(key)}" ${String(current)===key?'selected':''}>${escapeHTML(label)}</option>`).join('')
const hours = {1:'1 小时',6:'6 小时',24:'24 小时',72:'3 天',168:'7 天'}
const metrics = {users:'活跃账号',views:'页面访问',logins:'成功登录',failures:'登录失败或限流',joins:'新增成员',plays:'开始播放',errors:'播放报错',relay:'中转流量',requests:'网页请求',faults:'服务错误'}
const names = {home:'运行概况',members:'账号与访问',audit:'系统'}
document.querySelector('nav').innerHTML = Object.entries(pages).map(([key,title]) =>
  (names[key] ? '<small>'+names[key]+'</small>' : '') + button('go',title,key,'',key)).join('')
$('refresh').innerHTML = icon('refresh')
let page = 'home', data, busy = false, range = 7, metric = 'users', step = 0, query = '', filter = ''
let draft, fresh, timeout
const online = row => data.now - row.seen < 300000
const countOnline = () => new Set(data.sessions.filter(online).map(s => s.user)).size
const today = () => data.days.at(-1)
const series = () => data.days.slice(-range)
const sum = key => series().reduce((n,day) => n + (day[key] || 0),0)
const stateOf = row => row.ended ? row.recipient ? '已使用' : '已撤销' : row.expires <= data.now ? '已过期' : '待使用'
const activeSessions = name => data.sessions.filter(s => s.user === name)
function chart() {
  const rows = series()
  const unit = n => metric === 'relay' ? bytes(n) : fmt(n)
  const max = Math.max(1,...rows.map(r => r[metric] || 0))
  const ticks = Math.min(4,max)
  const top = Math.ceil(max/ticks)*ticks
  const width = Math.max(235,$('page').clientWidth * (page === 'home' && innerWidth > 1100 ? .64 : 1)-52)
  const start = metric === 'relay' ? 75 : 40
  const cell = (width-start)/range, bar = Math.min(34,cell*.57)
  let svg = ''
  for (let i=0;i<=ticks;i++) {
    const y = 171-150*i/ticks
    svg += `<line class="line" x1="${start}" y1="${y}" x2="${width}" y2="${y}"/><text x="${start-7}" y="${y+4}" text-anchor="end">${unit(top*i/ticks)}</text>`
  }
  rows.forEach((row,i) => {
    const v = row[metric] || 0, x = start+(i+.5)*cell, h = v/top*150
    const label = row.day.slice(5).replace('-','/')
    const stride = Math.ceil(60/cell)
    if (row.tracked) svg += `<rect x="${x-bar/2}" y="${171-(h||3)}" width="${bar}" height="${h||3}" rx="${Math.min(4,bar/3)}" class="${v?'':'faint'}"><title>${label} · ${unit(v)}</title></rect>`
    if ((range-i-1)%stride===0) svg += `<text x="${Math.min(x,width-17)}" y="194" text-anchor="middle">${label}</text>`
    if (v && range===7 && cell>48 && metric!=='relay') svg += `<text x="${x}" y="${164-h}" text-anchor="middle">${unit(v)}</text>`
  })
  return section('使用趋势',`<div class="bar"><select id="metric" aria-label="统计指标">${options(metrics,metric)}</select><strong>${metric==='users'?'日均 '+(sum(metric)/Math.max(1,series().filter(r=>r.tracked).length)).toFixed(1):'合计 '+unit(sum(metric))}</strong></div>
    <svg class="chart" role="img" aria-label="近 ${range} 天${metrics[metric]}" viewBox="0 0 ${width} 206">${svg}</svg><small>统计起始时间 ${date(data.start)} · 北京时间</small>`,
    `<div class="tabs">${[7,30].map(n=>`<button data-op="range" data-value="${n}" aria-pressed="${n===range}">${n} 天</button>`).join('')}</div>`)
}
function services() {
  const h = data.health
  const check = value => value == null ? pill('未配置') : value ? pill('已连接','good') : pill('连接异常','bad')
  return section('服务状态',
    item('网页服务',check(h.web),'','sessions')+item('登录验证',check(h.verify),'','members')+
    item('AI 检索',data.policy.ai ? check(h.ask) : pill('已暂停','amber'),'','pulse')+
    item('视频中转',data.policy.relay ? pill('已开启','good') : pill('已暂停','amber'),'','play')+
    item('邀请注册',data.policy.registration ? pill('已开启','good') : pill('已暂停','amber'),'','invites'),
    page==='home'?go('monitor','监控 →'):go('settings','设置 →'))
}
function overview() {
  const t = today(), enabled = data.members.filter(m => !m.disabled).length
  const events = data.audit.slice(0,5).map(row => item(row.action,`<time>${date(row.at)}</time>`,row.target)).join('')
  return `<div class="cards">${card('成员账号',`<span id="total">${data.members.length}</span>`,enabled+' 个启用 · '+(data.members.length-enabled)+' 个停用','members')}
    ${card('当前在线',countOnline(),data.playing+' 人播放中 · '+data.sessions.length+' 个会话','pulse')}
    ${card('今日访问',fmt(t.views),t.users+' 个活跃账号','stats')}
    ${card('今日中转',bytes(t.relay),fmt(t.plays)+' 次开始播放','play')}</div>
    <div class="grid">${chart()}${services()}</div>
    <div class="grid">${section('最近动态',events||empty('暂无记录'),go('audit'))}
    ${section('访问管理',item('待使用邀请',`<b id="pending">${data.invites.length}</b>`)+item('今日新增成员',fmt(t.joins))+item('今日登录失败或限流',fmt(t.failures))+item('今日服务错误',fmt(t.faults)),go('sessions','会话 →'))}</div>`
}
function stats() {
  return `<div class="cards">${card('页面访问',fmt(sum('views')),'近 '+range+' 天','stats')}
    ${card('开始播放',fmt(sum('plays')),fmt(sum('errors'))+' 次播放报错','play')}
    ${card('网页请求',fmt(sum('requests')),fmt(sum('faults'))+' 次服务错误','pulse')}
    ${card('中转流量',bytes(sum('relay')),'近 '+range+' 天','download')}</div>${chart()}
    ${section('每日明细',table(['日期','活跃账号','访问','登录','失败或限流','新增','播放','报错','中转流量'],series().filter(r=>r.tracked).reverse().map(r=>[r.day,r.users,fmt(r.views),fmt(r.logins),fmt(r.failures),fmt(r.joins),fmt(r.plays),fmt(r.errors),bytes(r.relay)]),'暂无数据'))}
    ${section('当前登录设备',Object.entries(data.sessions.reduce((groups,s)=>{groups[s.device]=(groups[s.device]||0)+1;return groups},{})).map(([device,n])=>item(device,n+' 个会话')).join('')||empty('暂无有效会话'),go('sessions','管理会话 →'))}
    <p class="hint">按北京时间统计。活跃账号按日去重，访问统计已登录的整页打开次数。播放事件由播放器报告，无痕模式、DNT 和 GPC 下不报告。中转流量按服务器发送的媒体响应字节估算，直连不计入。网页请求与 5xx 错误只统计网页服务。</p>`
}
function monitor() {
  const h = data.health, t = today()
  const gauge = (label,used,max) => `<div><div class="row"><strong>${label}</strong><small>${bytes(used)} / ${bytes(max)}</small></div><progress aria-label="${label}" value="${used}" max="${max}"></progress></div>`
  return `<div class="cards">${card('网页进程 CPU',h.cpu+'%','单核为 100%','pulse')}
    ${card('进程常驻内存',bytes(h.rss),escapeHTML(h.runtime || 'Node.js '+h.node),'monitor')}
    ${card('资料盘可用',bytes(h.available),'总容量 '+bytes(h.disk),'download')}
    ${card('今日服务错误',fmt(t.faults),fmt(t.requests)+' 次网页请求','stats')}</div>
    <div class="grid">${section('资源占用',item('服务运行时间',duration(h.uptime))+item('主机 CPU',h.hostCpu+'%','两次采样之间的使用率')+item('主机平均负载',h.load.map(n=>n.toFixed(2)).join(' / '),'1、5、15 分钟 · '+h.cores+' 个逻辑核心')+
      item('账号数据库',bytes(h.dbSize))+item('网页版本',escapeHTML(h.build))+
      `<div class="health-grid">${gauge('资料盘',h.disk-h.available,h.disk)}${h.limit&&h.memory?gauge('网页容器',h.memory,h.limit):gauge('主机内存',h.total-h.free,h.total)}</div>`)}
    ${services()}</div>${section('中转流量',item('今日用量',bytes(t.relay),'仅包含本站视频中转')+
      item('每日提醒',data.policy.relayLimit?data.policy.relayLimit+' GB':'未设置','达到阈值时在后台提示，播放不中断'),go('settings','调整提醒 →'))}`
}

function table(head, rows, fallback) {
  if (!rows.length) return empty(fallback)
  const size = 12, pages = Math.ceil(rows.length/size)
  step = Math.min(step,pages-1)
  const body = rows.slice(step*size,step*size+size).map(values=>'<tr>'+values.map((v,i)=>
    `<td data-label="${head[i]}" class="${['备注','对象','账号'].includes(head[i])?'note':''}">${v}</td>`).join('')+'</tr>').join('')
  return `<div class="table"><table><thead><tr>${head.map(h=>'<th>'+h+'</th>').join('')}</tr></thead><tbody>${body}</tbody></table></div>`+
    (pages>1?`<div class="pager">${step?button('step','上一页',step-1):''}${step+1} / ${pages}${step+1<pages?button('step','下一页',step+1):''}</div>`:'')
}
function search(rows, title, choices, fields, status, head, cells, fallback) {
  const matches = rows.filter(row=>(!filter||status(row)===filter) && fields(row).join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return `<section id="${page}"><div class="filters"><input type="search" id="query" aria-label="搜索" placeholder="${title}" value="${escapeHTML(query)}">
    <select aria-label="筛选" id="filter"><option value="">全部</option>${options(Object.fromEntries(choices.map(k=>[k,k])),filter)}</select>
    <small>共 ${matches.length} 条</small></div>${table(head,matches.map(cells),query||filter?'没有匹配的记录':fallback)}</section>`
}
function members() {
  return search(data.members,'搜索账号或备注',['启用','停用'],r=>[r.name,r.note],r=>r.disabled?'停用':'启用',
    ['账号','状态','备注','来源','最近登录','会话','操作'],r=>{
      const access = data.access.find(a=>a.user===r.name)
      return [`<strong>${escapeHTML(r.name)}</strong><small>${date(r.created)} 创建</small>`,
        r.disabled?pill('已停用','bad'):pill('启用','good'),escapeHTML(r.note)||'—',escapeHTML(r.source),
        access?date(access.last)+'<small>共 '+access.logins+' 次</small>':'尚未登录',activeSessions(r.name).length,
        button('edit','管理',r.name)+button(r.disabled?'enable':'disable',r.disabled?'恢复':'停用',r.name,'plain')]
    },'还没有成员。可直接创建账号或邀请同学注册。') + '<p class="hint">只列出后台创建和受邀注册的成员。原有网关账号由服务器单独管理。</p>'
}
function invites() {
  const active = data.policy.registration
  return section('生成邀请',active ? `<div class="form-grid"><label>邀请备注<input id="inviteNote" maxlength="80" placeholder="例如，同学的称呼"></label>
    <label>有效期<select id="hours">${options(hours,data.policy.inviteHours)}</select></label></div>
    <button id="invite" class="primary" data-op="invite">${icon('add')}生成邀请链接</button>
    <div id="result" ${fresh?'':'hidden'}><label id="caption" for="link">邀请 #${fresh?.id}</label>
    <div class="field-row"><input id="link" readonly value="${escapeHTML(fresh?.link)}"><button data-op="copy">复制链接</button></div>
    <small>每条链接只能成功注册一次。原链接仅在这里显示，请立即复制并私发。</small></div>`:'<p>已暂停邀请注册。恢复后，未过期且未撤销的邀请仍然可用。</p>',
    go('settings','注册设置 →'))+
    search(data.history,'搜索编号、备注或注册账号',['待使用','已使用','已撤销','已过期'],r=>[r.id,r.note,r.recipient],stateOf,
      ['邀请','备注','状态','生成于','到期时间','注册账号','操作'],r=>[`<b>邀请 #${r.id}</b>`,escapeHTML(r.note)||'—',
        pill(stateOf(r),r.recipient?'good':stateOf(r)==='待使用'?'amber':''),date(r.created),date(r.expires),escapeHTML(r.recipient)||'—',
        stateOf(r)==='待使用'?button('revoke','撤销',r.id,'danger'):date(r.ended)],'暂无邀请记录')
}
function sessions() {
  return search([...data.sessions].sort((a,b)=>b.seen-a.seen),'搜索账号或设备',['在线','空闲'],r=>[r.user,r.device],r=>online(r)?'在线':'空闲',
    ['账号','设备','状态','登录时间','最近活动','到期时间','操作'],r=>[escapeHTML(r.user),escapeHTML(r.device),
      online(r)?pill('在线','good'):pill('空闲'),date(r.started),date(r.seen),date(r.expires),button('disconnect','下线',r.id,'danger')+button('kick','全部退出',r.user,'plain')],
    '没有有效的网站登录会话。')+'<p class="hint">最近 5 分钟有已验证请求的会话显示为在线。全部退出只影响对应账号的网站登录。</p>'
}
function audit() {
  return search(data.audit,'搜索操作或对象',['账号','邀请','站点','会话','安全'],r=>[r.action,r.target],r=>r.kind,
    ['时间','类别','操作','对象'],r=>[date(r.at),pill(r.kind),escapeHTML(r.action),escapeHTML(r.target)||'—'],'暂无操作记录')+
    '<p class="hint">显示最近 500 条记录，时间为北京时间。登录失败仅统计次数。</p>'
}
function toggle(key,title,description,checked) {
  return `<label class="switch"><span>${title}<small>${description}</small></span><input type="checkbox" name="${key}" ${checked?'checked':''}></label>`
}
function settings() {
  const p = data.policy
  return `<form id="settings"><section><h2>站点功能</h2>
    ${toggle('registration','邀请注册','关闭后暂停签发和使用邀请，仍可直接开户。',p.registration)}
    ${toggle('ai','AI 找番','关闭后暂停所有账号的 AI 请求，保留个人配置。',p.ai)}
    ${toggle('relay','视频中转','关闭后拒绝后续中转请求，正在中转的播放可能中断。',p.relay)}
    <div class="form-grid">
      <label>邀请默认有效期<select name="inviteHours">${options(hours,p.inviteHours)}</select></label>
      <label>网站会话有效期<select name="hours">${options({...hours,12:'12 小时'},p.hours)}</select></label>
      <label>每账号登录会话上限<input name="devices" type="number" required min="0" max="20" value="${p.devices}"><small>0 为不限。下次登录时，最早的超额会话将退出。</small></label>
      <label>每日中转流量提醒（GB）<input name="relayLimit" type="number" required min="0" max="100000" value="${p.relayLimit}"><small>0 为不提醒，达到阈值后在后台显示提示。</small></label>
      <label class="wide">登录页公告<textarea name="announcement" maxlength="150" rows="3" placeholder="留空隐藏，最多 150 个字">${escapeHTML(p.announcement)}</textarea></label>
    </div>
    <div class="end"><button type="reset">还原修改</button><button class="primary">保存设置</button></div></section></form>`
}
function render() {
  $('title').textContent = pages[page]
  document.title = pages[page]+' · 番映管理后台'
  $('updated').textContent = '更新于 '+date(data.now)+' · 北京时间'
  document.querySelectorAll('nav button').forEach(el=>el.setAttribute('aria-current',el.dataset.value===page?'page':'false'))
  $('actions').innerHTML = page==='home'||page==='members' ?
    (page==='home'?button('go','邀请注册','invites','','invites'):'')+button('create','创建账号','','primary','add')
    : page==='stats'||page==='audit'?button('export','导出 CSV','','','download'):''
  const limit = data.policy.relayLimit
  const warning = limit && today().relay >= limit*1024**3 ? '<div class="callout">今日中转流量已达到 '+limit+' GB 提醒值。</div>':''
  $('page').innerHTML = warning + ({home:overview,stats,monitor,members,invites,sessions,audit,settings})[page]()
}
function navigate(key) {
  page=key
  step=0
  query=filter=''
  render()
  document.querySelector('[aria-current=page]').scrollIntoView({block:'nearest',inline:'nearest'})
  window.scrollTo(0,0)
}
function message(text, good=false) {
  clearTimeout(timeout)
  $('notice').hidden = !text
  $('notice').className = good?'success':''
  $('notice').textContent = text
  if (good) timeout = setTimeout(()=>{ $('notice').hidden = true },4500)
}
function closeEditor() {
  dialog.close()
  $('fields').replaceChildren()
  draft = undefined
}
function lock(reason) {
  closeEditor()
  sessionStorage.removeItem('session')
  data = fresh = undefined
  $('page').replaceChildren()
  $('console').hidden = true
  $('gate').hidden = false
  $('gateText').textContent = reason
}
async function request(body) {
  const response = await fetch('/manage',{method:'POST',cache:'no-store',mode:'same-origin',redirect:'error',
    headers:{'Content-Type':'application/json','X-Kazumi':'web','X-Admin-Session':sessionStorage.session||''},
    body:JSON.stringify(body),signal:AbortSignal.timeout(15000)})
  const payload = await response.json()
  if (response.status===401) lock('未登录')
  if (!response.ok) throw Error(payload.error)
  return payload
}
async function run(body, success='', target, quiet=false) {
  if (busy) return
  busy=true
  $('problem').hidden=true
  if (!quiet) message('')
  document.querySelectorAll('button').forEach(el=>el.disabled=true)
  try {
    if (body.op==='enter') {
      sessionStorage.session=(await request(body)).session
      body={op:'list'}
    }
    const result=await request(body)
    if (body.op==='exit') return lock('已退出。请通过 SSH 启动器重新打开后台。')
    if (result.link) fresh={link:result.link,id:result.id}
    if (!result.invites.some(r=>r.id===fresh?.id)) fresh=undefined
    data=result
    $('gate').hidden=true
    $('console').hidden=false
    $('state').textContent='SSH 已连接'
    $('state').className=''
    if (!quiet) closeEditor()
    if (target) navigate(target)
    else render()
    if (success) message(success,true)
  } catch (error) {
    const reason = error.name==='Error'?error.message:'连接中断，请检查 SSH 隧道后刷新。'
    if (!data) $('gateText').textContent='未登录 · '+reason
    else if (dialog.open) {
      $('problem').hidden=false
      $('problem').textContent=reason
    } else {
      if (error.name!=='Error') {
        $('state').textContent='连接中断'
        $('state').className='off'
      }
      message(reason)
    }
  } finally {
    busy=false
    document.querySelectorAll('button').forEach(el=>el.disabled=false)
  }
}

const username = name => `<label>账号<input id="name" name="name" required autocomplete="off" pattern="[a-zA-Z0-9_]{3,24}" maxlength="24" value="${escapeHTML(name)}" placeholder="3–24 位字母、数字或下划线"></label>`
const password = '<label>密码<input id="password" type="password" name="password" required minlength="10" maxlength="128" autocomplete="new-password" placeholder="至少 10 位"></label>'
function editor(op,value) {
  const row = data.members.find(r=>r.name===value)
  const who=escapeHTML(value)
  const user=data.sessions.find(s=>s.id===value)
  const actions={
    create:['创建账号',username('')+password,'创建账号'],
    edit:['管理 '+value,`<label>管理员备注<input name="note" maxlength="80" value="${escapeHTML(row?.note)}"></label>
      ${toggle('ai','允许 AI 找番','同时受站点开关控制。',row?.ai)}
      <div class="field-row">${button('rename','修改登录名',value)}${button('reset','重置密码',value)}
      ${activeSessions(value).length?button('kick','退出全部设备',value):''}</div>`,'保存修改'],
    reset:['重置密码',`<p>${who} 的所有登录会话将退出，请私下告知对方新密码。</p>`+password,'重置密码'],
    rename:['修改登录名',`<p>${who} 的所有设备需重新登录。收藏、进度和个人设置会保留。</p>`+username(value),'确认更名'],
    disable:['停用账号',`<p>${who} 将立即退出所有设备，恢复前无法登录。个人资料会保留。</p>`,'确认停用'],
    enable:['恢复账号',`<p>允许 ${who} 使用原密码重新登录。</p>`,'确认恢复'],
    disconnect:['结束会话',`<p>将 ${escapeHTML(user?.user)} 从 ${escapeHTML(user?.device)} 上的这个会话下线。</p>`,'确认下线'],
    kick:['退出全部设备',`<p>${who} 的所有网站会话将失效，需重新登录。</p>`,'全部退出'],
    revoke:['撤销邀请',`<p>邀请 #${who} 将立即失效，已发送的链接无法再使用。</p>`,'确认撤销'],
  }
  const [title,html,submit]=actions[op]
  draft={op,value,user:user?.user}
  $('dialogTitle').textContent=title
  $('fields').innerHTML=html
  $('fields').querySelectorAll('button').forEach(el=>el.type='button')
  $('problem').hidden=true
  $('save').textContent=submit
  if (!dialog.open) dialog.showModal()
  $('fields').querySelector('input')?.focus()
}
$('editor').onsubmit=e=>{
  e.preventDefault()
  const {op,value,user}=draft
  const form=new FormData(e.target)
  const body={op,name:value}
  if (op==='create') body.name=form.get('name')
  if (op==='rename') body.next=form.get('name')
  if (op==='create'||op==='reset') body.password=form.get('password')
  if (op==='edit') Object.assign(body,{ai:form.has('ai'),note:form.get('note')})
  if (op==='revoke') body.id=Number(value)
  if (op==='disconnect') Object.assign(body,{op:'kick',name:user,id:value})
  void run(body,op==='create'?'已创建账号 '+body.name:'操作已完成',op==='create'?'members':undefined)
}
$('page').onsubmit=e=>{
  e.preventDefault()
  const form=new FormData(e.target)
  const body={op:'settings',announcement:form.get('announcement')}
  for (const key of ['ai','relay','registration']) body[key]=form.has(key)
  for (const key of ['hours','inviteHours','devices','relayLimit']) body[key]=Number(form.get(key))
  void run(body,'站点设置已保存')
}
function download() {
  const rows=page==='stats'?[['日期',...Object.values(metrics)],...series().filter(r=>r.tracked).map(r=>[r.day,...Object.keys(metrics).map(k=>r[k]||0)])]
    :[['时间 UTC','类别','操作','对象'],...data.audit.map(r=>[new Date(r.at).toISOString(),r.kind,r.action,r.target])]
  if (page==='stats') rows[0][8]='中转流量（字节）'
  const csv=rows.map(row=>row.map(v=>'"'+String(v).replace(/^[=+@\-\t\r]/,"'$&").replaceAll('"','""')+'"').join(',')).join('\r\n')
  const a=document.createElement('a')
  a.href=URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'}))
  a.download=pages[page]+'-'+today().day+'.csv'
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),10000)
}
document.addEventListener('click',async e=>{
  const el=e.target.closest('button[data-op]')
  if (!el||busy) return
  const {op,value}=el.dataset
  if (op==='go') { message(''); navigate(value) }
  else if (op==='range') { range=Number(value); step=0; render() }
  else if (op==='step') { step=Number(value); render() }
  else if (op==='invite') await run({op,hours:Number($('hours').value),note:$('inviteNote').value})
  else if (op==='copy') {
    try { await navigator.clipboard.writeText($('link').value); el.textContent='已复制' }
    catch { $('link').select(); message('请手动复制选中的链接。') }
  } else if (op==='export') download()
  else editor(op,value)
})
$('page').onchange=e=>{
  if (e.target.id==='metric') metric=e.target.value
  else if (e.target.id==='filter') filter=e.target.value
  else return
  step=0
  render()
}
$('page').oninput=e=>{
  if (e.target.id!=='query' || e.isComposing) return
  query=e.target.value
  const caret=e.target.selectionStart
  step=0
  render()
  $('query').focus()
  $('query').setSelectionRange(caret,caret)
}
$('close').onclick=$('cancel').onclick=closeEditor
dialog.oncancel=e=>{ e.preventDefault(); if (!busy) closeEditor() }
$('refresh').onclick=()=>run({op:'list'},'已刷新')
$('exit').onclick=()=>run({op:'exit'})
addEventListener('pagehide',()=>{ fresh=undefined; closeEditor(); $('page').replaceChildren() })
addEventListener('pageshow',e=>{ if (e.persisted) void run({op:'list'}) })
setInterval(()=>{
  if (!data || document.hidden || dialog.open || busy || !['home','stats','monitor','sessions'].includes(page) ||
      document.activeElement?.matches('input,select')) return
  void run({op:'list'},'',undefined,true)
},30000)
void run(ticket ? {op:'enter',ticket} : {op:'list'})
