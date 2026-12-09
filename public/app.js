(() => {
  const $ = (id) => document.getElementById(id);
  const REASON = { out_of_range: '不在当前范围内', category: '不属于当前类别' };

  const state = {
    loc: null, // { lng, lat, coord: 'wgs84' | 'gcj02', label }
    category: 'all',
    wheelId: null, // 服务端组好的这一盘；转的时候只从这一盘里抽
    slices: [],
    favLimit: 10,
    spinning: false,
    wheelLoading: false, // 正在组新的一盘：这期间不能转，否则会用旧盘抽、新盘显示
    reloadAfterSpin: false, // 转动中改了筛选/常去的店，转完后补一次加载
    wheelStale: false, // 刚转完：下次转之前先换一盘（避开刚转到的店）
    status: null,
    order: null,
    nickname: '',
  };

  // ---------- 工具（见 common.js）----------
  const { api, toast, onEnter, el, clip, renderPoi } = window.EatWhat;

  // ---------- 转盘（绘制与动画见 common.js）----------
  const wheel = window.EatWhat.createWheel($('wheel'), () => state.slices, '定位后即可开转');
  const draw = () => wheel.draw();
  const animateTo = (index) => wheel.animateTo(index);

  // ---------- 数据 ----------
  const locParams = () => ({
    lng: state.loc.lng,
    lat: state.loc.lat,
    coord: state.loc.coord,
    radius: Number($('radius').value),
    category: state.category,
    minRating: Number($('minRating').value),
    price: $('price').value,
  });

  // 组一盘（服务端决定盘面）。连续切换筛选时只认最后一次的结果
  let wheelSeq = 0;
  async function loadWheel() {
    if (!state.loc) return;
    // 转动中不能换盘（会让指针和结果对不上），记下来，转完再加载
    if (state.spinning) {
      state.reloadAfterSpin = true;
      return;
    }
    const seq = ++wheelSeq;
    setWheelLoading(true);
    $('wheelInfo').textContent = '加载中…';
    try {
      const data = await api('POST', '/api/wheel', locParams());
      if (seq !== wheelSeq) return;
      state.wheelId = data.wheelId;
      state.slices = data.slices;
      state.wheelStale = false;
      renderWheelInfo(data);
      renderFavorites(data.favorites);
      renderBlocked(data.blocked || []);
    } catch (e) {
      if (seq !== wheelSeq) return;
      state.wheelId = null;
      state.slices = [];
      $('wheelInfo').textContent = e.message;
      $('btnReshuffle').hidden = true;
    } finally {
      if (seq === wheelSeq) setWheelLoading(false);
    }
    draw();
  }

  function setWheelLoading(on) {
    state.wheelLoading = on;
    $('btnSpin').disabled = on || state.spinning;
  }

  function renderWheelInfo(d) {
    const rating = Number($('minRating').value);
    const conds = [rating && `${rating} 分以上`, $('price').value !== 'all' && `人均 ${$('price').selectedOptions[0].text}`]
      .filter(Boolean)
      .join('、');
    let text;
    if (d.favCount) {
      text = `常去 ${d.favCount} 家 + 随机 ${d.randomCount} 家`;
      if (d.randomCount < d.favCount) text += `（符合条件的随机店只有 ${d.randomCount} 家）`;
    } else {
      text = `从附近 ${d.candidateTotal} 家店${conds ? `（${conds}）` : ''}里随机 ${d.randomCount} 家`;
    }
    if (d.excludedRecent) text += `，已避开最近 ${d.recentDays} 天转到过的 ${d.excludedRecent} 家`;
    else if (d.recentRelaxed) text += '（附近的店太少，没有避开最近转到过的）';
    $('wheelInfo').textContent = text;
    $('btnReshuffle').hidden = d.candidateTotal <= d.randomCount; // 没有更多可换时隐藏
  }

  // ---------- 不想吃的店 ----------
  function renderBlocked(list) {
    $('blockedBox').hidden = !list.length;
    $('blockedSummary').textContent = list.length ? `${list.length} 家` : '';
    const box = $('blockedList');
    box.textContent = '';
    for (const b of list) {
      const undo = el('button', { className: 'link', textContent: '恢复' });
      undo.onclick = () => unblock(b.id, b.name);
      box.append(
        el('div', { className: 'item' }, [
          el('div', { className: 'item-main' }, [el('div', { className: 'item-name', textContent: b.name })]),
          undo,
        ])
      );
    }
  }

  async function block(p, btn) {
    btn.disabled = true;
    try {
      await api('POST', '/api/blocked', { poiId: p.id });
      btn.textContent = '已设为不想吃，以后不会再转到它';
      toast(`以后不会再转到「${clip(p.name, 12)}」`);
      loadWheel();
    } catch (e) {
      btn.disabled = false;
      toast(e.message);
    }
  }

  async function unblock(id, name) {
    try {
      await api('DELETE', '/api/blocked/' + encodeURIComponent(id));
      toast(`已恢复「${clip(name, 12)}」`);
      loadWheel();
    } catch (e) {
      toast(e.message);
    }
  }

  // ---------- 常去的店 ----------
  function renderFavorites(list) {
    const box = $('favList');
    box.textContent = '';
    $('favSummary').textContent = list.length ? `${list.length}/${state.favLimit}` : '';
    if (!list.length) {
      box.append(el('p', { className: 'muted small', textContent: '还没有。搜一下你常去的店加进来吧。' }));
      return;
    }
    for (const f of list) {
      const del = el('button', { className: 'link', textContent: '删除' });
      del.onclick = () => removeFavorite(f.id, f.name);
      const meta = [`${f.distance} 米`, f.rating && `⭐${f.rating}`, f.reason && REASON[f.reason]]
        .filter(Boolean)
        .join(' · ');
      box.append(
        el('div', { className: 'item' + (f.included ? '' : ' off') }, [
          el('div', { className: 'item-main' }, [
            el('div', { className: 'item-name', textContent: '★ ' + f.name }),
            el('div', { className: 'muted small', textContent: meta }),
          ]),
          del,
        ])
      );
    }
  }

  async function searchFavorites() {
    const keyword = $('favInput').value.trim();
    if (!keyword) return toast('输入店名再搜');
    if (!state.loc) return toast('请先定位或输入地址');
    const box = $('favResults');
    box.textContent = '搜索中…';
    try {
      const { items } = await api('POST', '/api/search', { ...locParams(), keyword });
      box.textContent = '';
      if (!items.length) {
        const range = $('radius').selectedOptions[0].text;
        box.append(el('p', { className: 'muted small', textContent: `${range}内没搜到「${keyword}」` }));
        return;
      }
      for (const p of items) {
        const btn = el('button', { className: 'ghost small-btn', textContent: p.fav ? '已添加' : '添加', disabled: p.fav });
        btn.onclick = () => addFavorite(p, btn);
        const meta = [`${p.distance} 米`, p.rating && `⭐${p.rating}`, p.cost && `人均¥${p.cost}`, p.address]
          .filter(Boolean)
          .join(' · ');
        box.append(
          el('div', { className: 'item' }, [
            el('div', { className: 'item-main' }, [
              el('div', { className: 'item-name', textContent: p.name }),
              el('div', { className: 'muted small', textContent: meta }),
            ]),
            btn,
          ])
        );
      }
    } catch (e) {
      box.textContent = '';
      toast(e.message);
    }
  }

  async function addFavorite(p, btn) {
    btn.disabled = true;
    try {
      await api('POST', '/api/favorites', { poiId: p.id });
      btn.textContent = '已添加';
      toast(`已添加「${clip(p.name, 12)}」`);
      loadWheel();
    } catch (e) {
      btn.disabled = false;
      toast(e.message);
    }
  }

  async function removeFavorite(id, name) {
    try {
      await api('DELETE', '/api/favorites/' + encodeURIComponent(id));
      toast(`已删除「${clip(name, 12)}」`);
      $('favResults').textContent = ''; // 搜索结果里的「已添加」状态过时了，清掉
      loadWheel();
    } catch (e) {
      toast(e.message);
    }
  }

  function renderStatus() {
    const s = state.status;
    if (!s) return;
    $('demoTip').hidden = !s.demo;
    const parts = [];
    parts.push(s.freeLeft > 0 ? `今日免费次数：${s.freeLeft}` : '今日免费次数已用完');
    if (s.credits > 0) parts.push(`已购次数：${s.credits}`);
    // 页面刷新后恢复未完成的订单
    if (s.openOrder && (!state.order || state.order.orderId !== s.openOrder.orderId)) trackOrder(s.openOrder);
    const o = state.order;
    if (o && o.status === 'claimed') parts.push(`订单 ${o.code} 等待管理员确认`);
    $('status').textContent = parts.join(' · ');
    const buy = $('btnBuy');
    const noChance = s.freeLeft <= 0 && s.credits <= 0;
    buy.hidden = !(o || noChance);
    buy.textContent = o ? `查看订单（备注 ${o.code}）` : `不满意？扫码支付 ¥${s.amount}，再转一次`;
  }

  async function refreshStatus() {
    state.status = await api('GET', '/api/status');
    renderStatus();
  }

  // ---------- 定位 ----------
  function setLoc(loc) {
    state.loc = loc;
    $('locLabel').textContent = '📍 ' + loc.label;
    loadWheel();
    loadBoard();
  }

  // 每次「定位」或「用此地址」都会让之前还没返回的位置结果作废，以最后一次操作为准
  let locSeq = 0;

  function locate() {
    if (!navigator.geolocation) {
      $('locLabel').textContent = '浏览器不支持定位，请输入地址';
      return;
    }
    const seq = ++locSeq;
    $('locLabel').textContent = '定位中…';
    navigator.geolocation.getCurrentPosition(
      (p) => {
        if (seq !== locSeq) return; // 用户已经手动输入了地址，不再覆盖
        setLoc({ lng: p.coords.longitude, lat: p.coords.latitude, coord: 'wgs84', label: '当前位置' });
      },
      (err) => {
        if (seq !== locSeq) return;
        $('locLabel').textContent = '定位失败（需 HTTPS/授权），请输入地址';
        console.warn(err);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  }

  async function useAddress() {
    const address = $('addrInput').value.trim();
    if (!address) return toast('请输入地址');
    const seq = ++locSeq;
    try {
      const g = await api('GET', '/api/geocode?address=' + encodeURIComponent(address));
      if (seq !== locSeq) return;
      setLoc({ lng: g.lng, lat: g.lat, coord: 'gcj02', label: g.label });
    } catch (e) {
      toast(e.message);
    }
  }

  // ---------- 转 ----------
  function showResult(p) {
    const box = $('result');
    renderPoi(box, p);
    if (!p.fav) {
      const no = el('button', { className: 'link', textContent: '🚫 不想吃这家，以后别转到它' });
      no.onclick = () => block(p, no);
      box.append(el('div', { className: 'result-actions' }, [no]));
    }
    box.hidden = false;
  }

  async function spin() {
    if (state.spinning) return;
    if (!state.loc) return toast('请先定位或输入地址');
    if (state.wheelLoading) return toast('转盘还在加载，稍等一下');
    // 上一次转完后，先换一盘再转：避开刚转到的店（最近转到过的会被服务端排除）
    if (state.wheelStale) {
      state.wheelStale = false;
      await loadWheel();
    }
    if (!state.slices.length || !state.wheelId) return toast('附近没有可转的餐厅');
    state.spinning = true;
    $('btnSpin').disabled = true;
    $('result').hidden = true;
    try {
      const r = await api('POST', '/api/spin', { wheelId: state.wheelId });
      await animateTo(r.index);
      showResult(r.poi);
      state.wheelStale = true;
      if (state.nickname) loadBoard(); // 公开了昵称：结果已进「今天大家吃什么」
      state.status = r.status;
      renderStatus();
    } catch (e) {
      if (e.code === 'no_chance') {
        await refreshStatus();
        toast('今天的免费次数用完了，可扫码再转一次');
      } else if (e.code === 'wheel_expired') {
        state.spinning = false;
        await loadWheel(); // 服务重启或放太久，重新组一盘（没扣次数）
        toast(e.message);
      } else toast(e.message);
    } finally {
      state.spinning = false;
      $('btnSpin').disabled = state.wheelLoading;
      if (state.reloadAfterSpin) {
        state.reloadAfterSpin = false;
        loadWheel();
      }
    }
  }

  // ---------- 支付 ----------
  // manual 模式：扫管理员收款码转账（备注 4 位码）→「我已付款」→ 管理员后台确认 → 自动加次数
  const FINAL = ['paid', 'rejected', 'cancelled', 'expired'];
  let pollTimer;

  function renderPayModal() {
    const o = state.order;
    const s = state.status;
    if (!o || !s) return;
    const manual = s.payMode === 'manual';
    const claimed = o.status === 'claimed';
    const qr = $('qrBox');
    qr.textContent = '';
    if (manual && s.hasQr) {
      const img = document.createElement('img');
      img.src = '/pay-qr';
      img.alt = '收款码';
      qr.appendChild(img);
    } else {
      qr.textContent = manual ? '管理员还没放收款码，请直接联系管理员' : '模拟支付（开发用）';
    }
    $('payTitle').textContent = claimed ? '等待管理员确认' : '扫码支付，再转一次';
    $('payAmount').textContent = '¥' + o.amount;
    $('payCode').textContent = o.code;
    $('payHint').textContent = claimed
      ? '已通知管理员，确认到账后会自动加 1 次机会，可以先关掉这个窗口。'
      : manual
        ? '转账时请备注上面的 4 位数字，付完点「我已付款」。请在 30 分钟内完成，超时订单自动失效。'
        : '';
    $('btnClaim').hidden = !manual || claimed;
    $('btnMockPay').hidden = manual || claimed;
    $('btnPayCancel').hidden = claimed;
  }

  /** 跟踪一个订单：未结束就每 3 秒查一次状态（弹窗关了也继续查） */
  function trackOrder(o) {
    clearInterval(pollTimer);
    state.order = o && !FINAL.includes(o.status) ? o : null;
    if (state.order) pollTimer = setInterval(checkOrder, 3000);
  }

  async function checkOrder() {
    if (!state.order) return;
    let o;
    try {
      o = await api('GET', '/api/orders/' + state.order.orderId);
    } catch {
      return;
    }
    const prev = state.order.status;
    if (FINAL.includes(o.status)) {
      trackOrder(null);
      $('payModal').hidden = true;
      if (o.status === 'paid') toast('付款已确认，获得 1 次机会！');
      else if (o.status === 'rejected') toast(`订单 ${o.code} 没有确认到账，有疑问请联系管理员`);
      else if (o.status === 'expired') toast(`订单 ${o.code} 超过 30 分钟已失效`);
      await refreshStatus();
    } else if (o.status !== prev) {
      state.order = o;
      renderPayModal();
      renderStatus();
    }
  }

  async function openPay() {
    if (!state.order) {
      try {
        trackOrder(await api('POST', '/api/orders'));
      } catch (e) {
        return toast(e.message);
      }
    }
    renderPayModal();
    renderStatus();
    $('payModal').hidden = false;
  }

  async function orderAction(action) {
    if (!state.order) return;
    try {
      const o = await api('POST', `/api/orders/${state.order.orderId}/${action}`);
      if (FINAL.includes(o.status)) {
        state.order = o; // 交给 checkOrder 统一收尾
        return checkOrder();
      }
      trackOrder(o);
      renderPayModal();
      renderStatus();
    } catch (e) {
      if (e.code === 'order_expired') {
        trackOrder(null);
        $('payModal').hidden = true;
        await refreshStatus();
      }
      toast(e.message);
    }
  }

  async function cancelPay() {
    if (!state.order) return;
    try {
      await api('POST', `/api/orders/${state.order.orderId}/cancel`);
    } catch (e) {
      return toast(e.message);
    }
    trackOrder(null);
    $('payModal').hidden = true;
    await refreshStatus(); // 用最新状态，避免旧的 openOrder 把已取消的单又挂回来
  }

  // ---------- 一起吃：昵称 / 组队 ----------
  async function saveNickname() {
    try {
      const { nickname } = await api('POST', '/api/profile', { nickname: $('nickInput').value });
      $('nickInput').value = nickname;
      state.nickname = nickname;
      toast(nickname ? `昵称已保存：${nickname}` : '已清除昵称，你的结果不再公开');
      loadBoard();
    } catch (e) {
      toast(e.message);
    }
  }

  function needNickname() {
    if (state.nickname) return false;
    toast('先设置一个昵称，大家才知道你是谁');
    $('nickInput').focus();
    return true;
  }

  async function createRoom() {
    if (!state.loc) return toast('请先定位或输入地址');
    if (needNickname()) return;
    try {
      const { code } = await api('POST', '/api/rooms', locParams());
      location.href = '/room.html?code=' + encodeURIComponent(code);
    } catch (e) {
      toast(e.message);
    }
  }

  function joinRoom() {
    const code = $('roomCodeInput').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(code)) return toast('房间码是 5 位字母或数字');
    location.href = '/room.html?code=' + encodeURIComponent(code);
  }

  // ---------- 今天大家吃什么 ----------
  let boardSeq = 0;
  async function loadBoard() {
    if (!state.loc) return;
    const seq = ++boardSeq;
    const q = new URLSearchParams({ lng: state.loc.lng, lat: state.loc.lat, coord: state.loc.coord });
    try {
      const data = await api('GET', '/api/plans?' + q);
      if (seq === boardSeq) renderBoard(data);
    } catch (e) {
      if (seq === boardSeq) $('boardList').textContent = e.message;
    }
  }

  function renderBoard({ groups, mine }) {
    const box = $('boardList');
    box.textContent = '';
    if (!groups.length) {
      box.append(
        el('p', {
          className: 'muted small',
          textContent: state.nickname
            ? '附近还没有人公开今天去哪吃。转一下，你就是第一个！'
            : '附近还没有人公开今天去哪吃。设个昵称再转，同事就能看到你去哪了。',
        })
      );
      return;
    }
    for (const g of groups) {
      const isMine = mine && mine.poiId === g.poi.id;
      const names = g.people.map((p) => (p.isMe ? '我' : p.nickname)).join('、');
      const meta = [g.poi.distance !== '' && `${g.poi.distance} 米`, g.poi.rating && `⭐${g.poi.rating}`, g.poi.cost && `人均¥${g.poi.cost}`]
        .filter(Boolean)
        .join(' · ');
      const btns = el('div', { className: 'btns' });
      if (isMine) {
        const cancel = el('button', { className: 'ghost small-btn', textContent: '不去了' });
        cancel.onclick = () => cancelPlan();
        btns.append(cancel);
      } else {
        const join = el('button', { className: 'small-btn', textContent: '我也去' });
        join.onclick = () => joinPlan(g.poi);
        btns.append(join);
      }
      const nav = el('button', { className: 'ghost small-btn', textContent: '导航' });
      nav.onclick = () => window.EatWhat.openNav(g.poi, Number(g.poi.distance) > 1200 ? 'ride' : 'walk');
      btns.append(nav);
      const title = el('div', { className: 'item-name', textContent: `${g.poi.name}` });
      if (isMine) title.append(el('span', { className: 'badge-me', textContent: '我去这家' }));
      box.append(
        el('div', { className: 'item' }, [
          el('div', { className: 'item-main' }, [
            title,
            el('div', { className: 'people', textContent: `👥 ${g.people.length} 人：${names}` }),
            meta && el('div', { className: 'muted small', textContent: meta }),
          ].filter(Boolean)),
          btns,
        ])
      );
    }
  }

  async function joinPlan(poi) {
    if (needNickname()) return;
    try {
      await api('POST', '/api/plans/join', { poiId: poi.id });
      toast(`今天去「${clip(poi.name, 12)}」，已告诉大家`);
      loadBoard();
    } catch (e) {
      toast(e.message);
    }
  }

  async function cancelPlan() {
    try {
      await api('DELETE', '/api/plans/mine');
      loadBoard();
    } catch (e) {
      toast(e.message);
    }
  }

  // ---------- 初始化 ----------
  async function init() {
    const meta = await api('GET', '/api/meta');
    state.status = meta;
    state.favLimit = meta.favLimit || 10;
    api('GET', '/api/profile')
      .then(({ nickname }) => {
        state.nickname = nickname;
        $('nickInput').value = nickname;
      })
      .catch(() => {});
    renderStatus();

    const chips = $('chips');
    for (const c of meta.categories) {
      const b = document.createElement('button');
      b.className = 'chip' + (c.key === state.category ? ' on' : '');
      b.textContent = c.name;
      b.onclick = () => {
        state.category = c.key;
        chips.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === b));
        loadWheel();
      };
      chips.appendChild(b);
    }

    $('radius').onchange = loadWheel;
    $('minRating').onchange = loadWheel;
    $('price').onchange = loadWheel;
    $('btnReshuffle').onclick = loadWheel;
    $('btnFavSearch').onclick = searchFavorites;
    onEnter($('favInput'), searchFavorites);
    $('btnLocate').onclick = locate;
    $('btnAddr').onclick = useAddress;
    onEnter($('addrInput'), useAddress);
    $('btnNick').onclick = saveNickname;
    onEnter($('nickInput'), saveNickname);
    $('btnCreateRoom').onclick = createRoom;
    $('btnJoinRoom').onclick = joinRoom;
    onEnter($('roomCodeInput'), joinRoom);
    $('btnBoardRefresh').onclick = loadBoard;
    // 页面开着时每分钟刷新一次榜单（切到后台不刷）
    setInterval(() => document.visibilityState === 'visible' && loadBoard(), 60e3);
    $('btnSpin').onclick = spin;
    $('btnBuy').onclick = openPay;
    $('btnClaim').onclick = () => orderAction('claim');
    $('btnMockPay').onclick = () => orderAction('mock-pay');
    $('btnPayCancel').onclick = cancelPay;
    $('btnPayClose').onclick = () => ($('payModal').hidden = true);

    locate();
  }

  init().catch((e) => toast(e.message));
})();
