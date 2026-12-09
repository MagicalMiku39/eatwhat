// 组队转盘页面：通过 SSE 实时收到房间状态，所有人看同一个转盘一起转。
(() => {
  const $ = (id) => document.getElementById(id);
  const { api, toast, el, onEnter, renderPoi, createWheel } = window.EatWhat;
  const SPIN_MS = 4800; // 和服务端一致
  const CATEGORY = { all: '全部', chinese: '中餐', western: '西餐', japanese: '日料', korean: '韩餐', sea: '东南亚', hotpot: '火锅', bbq: '烧烤', fastfood: '快餐', noodle: '面·粉', cafe: '咖啡甜品' };
  const PRICE = { all: '', lt30: '人均 30 元以下', '30to80': '人均 30–80 元', gt80: '人均 80 元以上' };

  const code = (new URLSearchParams(location.search).get('code') || '').toUpperCase();
  const state = { room: null, slices: [], lastSpinId: null, animating: false, es: null };
  const wheel = createWheel($('wheel'), () => state.slices, '等房主开转');

  function showEnded(text) {
    if (state.es) state.es.close();
    $('roomView').hidden = true;
    $('nickBox').hidden = true;
    $('ended').hidden = false;
    if (text) $('endedText').textContent = text;
  }

  // ---------- 渲染 ----------
  function render(s) {
    state.room = s;
    $('roomCode').textContent = s.code;
    const info = [
      `范围 ${s.loc.radius >= 1000 ? s.loc.radius / 1000 + ' 公里' : s.loc.radius + ' 米'}`,
      CATEGORY[s.loc.category],
      s.loc.minRating && `${s.loc.minRating} 分以上`,
      PRICE[s.loc.price],
      `${s.slices.length} 家店`,
    ].filter(Boolean);
    $('roomInfo').textContent = info.join(' · ');

    const members = $('members');
    members.textContent = '';
    for (const m of s.members) {
      const label = (m.isHost ? '👑 ' : '') + m.nickname + (m.isMe ? '（我）' : '') + (m.vetoed ? ' 🙅' : '');
      members.append(el('span', { className: 'member' + (m.isMe ? ' me' : '') + (m.vetoed ? ' vetoed' : ''), textContent: label }));
    }

    const events = $('events');
    events.textContent = '';
    for (const e of [...s.events].reverse()) {
      const t = new Date(e.at);
      const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
      events.append(el('li', {}, [el('time', { textContent: hm }), e.text]));
    }

    // 有新的一转：先换上最新的盘面（否决会拿掉一格），再一起转
    if (s.spin.id !== state.lastSpinId) {
      const first = state.lastSpinId === null;
      state.lastSpinId = s.spin.id;
      state.slices = s.slices;
      if (s.spin.index === null) {
        wheel.draw();
      } else {
        const elapsed = s.serverNow - s.spin.at;
        if (first || elapsed > SPIN_MS - 800) {
          // 刚进房间，或消息来晚了：直接停在结果上
          wheel.jumpTo(s.spin.index);
          if (s.status !== 'waiting') showResult(s.slices[s.spin.index]);
        } else {
          spinTo(s.spin.index, SPIN_MS - Math.max(0, elapsed));
        }
      }
    } else if (!state.animating && s.slices.length !== state.slices.length) {
      state.slices = s.slices;
      wheel.draw();
    }
    renderControls();
  }

  async function spinTo(index, dur) {
    state.animating = true;
    $('result').hidden = true;
    renderControls();
    const poi = state.slices[index];
    await wheel.animateTo(index, dur);
    state.animating = false;
    showResult(poi);
    renderControls();
  }

  function showResult(p) {
    if (!p) return;
    renderPoi($('result'), p);
    $('result').hidden = false;
  }

  function renderControls() {
    const s = state.room;
    if (!s) return;
    const busy = state.animating || s.status === 'spinning';
    const spinBtn = $('btnSpin');
    spinBtn.disabled = !s.me.isHost || busy;
    spinBtn.textContent = s.me.isHost ? '转!' : '等';

    let hint;
    if (busy) hint = '转盘转动中…';
    else if (s.status === 'waiting') hint = s.me.isHost ? '人到齐了就点「转!」（用你自己的次数）' : '等房主开转…';
    else if (s.me.canVeto) hint = '不满意？每人有一次否决机会，否决后免费重转';
    else if (s.vetoesLeft <= 0) hint = '这个房间的否决次数用完了，就它吧！';
    else hint = s.me.vetoed ? '你已经否决过了，就它吧！' : '就它了！';
    $('hint').textContent = hint;

    const veto = $('btnVeto');
    veto.hidden = !(s.me.canVeto && !busy && s.result);
    if (!veto.hidden) veto.textContent = `🙅 否决「${s.result.name}」，重转（房间还剩 ${s.vetoesLeft} 次）`;
  }

  // ---------- 实时连接 ----------
  function connect() {
    const es = new EventSource(`/api/rooms/${encodeURIComponent(code)}/events`);
    state.es = es;
    es.onmessage = (e) => render(JSON.parse(e.data));
    es.addEventListener('closed', () => showEnded('房间已经结束了（大家都退出了，或超过 2 小时没动静）。'));
    es.onerror = async () => {
      // 浏览器会自动重连；如果是房间没了（404），连接会彻底关闭
      if (es.readyState === EventSource.CLOSED) {
        try {
          await api('GET', `/api/rooms/${encodeURIComponent(code)}`);
          setTimeout(connect, 2000); // 房间还在，只是断线了：稍后重连
        } catch {
          showEnded();
        }
      }
    };
  }

  // ---------- 操作 ----------
  async function join() {
    try {
      render(await api('POST', `/api/rooms/${encodeURIComponent(code)}/join`));
      $('nickBox').hidden = true;
      $('roomView').hidden = false;
      wheel.resize();
      connect();
    } catch (e) {
      if (e.status === 404) showEnded();
      else toast(e.message);
    }
  }

  async function saveNickAndJoin() {
    try {
      const { nickname } = await api('POST', '/api/profile', { nickname: $('nickInput').value });
      if (!nickname) return toast('昵称不能为空');
      join();
    } catch (e) {
      toast(e.message);
    }
  }

  async function act(path) {
    try {
      render(await api('POST', `/api/rooms/${encodeURIComponent(code)}/${path}`));
    } catch (e) {
      toast(e.message);
    }
  }

  async function copyLink() {
    const link = `${location.origin}/room.html?code=${code}`;
    try {
      await navigator.clipboard.writeText(link);
      toast('邀请链接已复制，发到群里吧');
    } catch {
      // 不支持剪贴板（比如 HTTP 下）：显示出来让用户自己复制
      const input = $('copyLink');
      input.value = link;
      input.hidden = false;
      input.select();
      toast('长按或 Ctrl+C 复制链接');
    }
  }

  async function leave() {
    try {
      await api('POST', `/api/rooms/${encodeURIComponent(code)}/leave`);
    } catch {}
    if (state.es) state.es.close();
    location.href = '/';
  }

  // ---------- 初始化 ----------
  async function init() {
    if (!/^[A-Z0-9]{5}$/.test(code)) return showEnded('房间码不对，请检查链接。');
    $('btnSpin').onclick = () => act('spin');
    $('btnVeto').onclick = () => act('veto');
    $('btnCopy').onclick = copyLink;
    $('btnLeave').onclick = leave;
    $('btnJoin').onclick = saveNickAndJoin;
    onEnter($('nickInput'), saveNickAndJoin);

    let room;
    try {
      room = await api('GET', `/api/rooms/${encodeURIComponent(code)}`);
    } catch (e) {
      return showEnded(e.status === 404 ? undefined : e.message);
    }
    if (room.me.joined) {
      $('roomView').hidden = false;
      render(room);
      wheel.resize();
      return connect();
    }
    const { nickname } = await api('GET', '/api/profile');
    if (nickname) return join();
    $('nickBox').hidden = false;
    $('nickInput').focus();
  }

  init().catch((e) => toast(e.message));
})();
