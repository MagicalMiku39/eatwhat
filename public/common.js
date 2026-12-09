// 首页和组队房间共用的工具：请求、提示、转盘绘制与动画、结果卡片、高德导航。
// 挂在 window.EatWhat 上（不用模块打包，两个页面直接 <script> 引入）。
(() => {
  const COLORS = ['#fb923c', '#fbbf24', '#a3e635', '#34d399', '#22d3ee', '#60a5fa', '#a78bfa', '#f472b6', '#f87171', '#fcd34d', '#4ade80', '#38bdf8'];

  // ---------- 请求 / 提示 / DOM ----------
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || '请求失败');
      err.code = data.error;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2500);
  }

  /**
   * 输入框按回车时执行 fn。
   * 注意：不能写成 onkeydown = (e) => e.key === 'Enter' && fn() ——
   * 非回车键时返回 false，浏览器会把按键取消掉（退格、删除、字母全失效）。
   * 中文输入法选词时按的回车（isComposing）也不算。
   */
  function onEnter(input, fn) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        fn();
      }
    });
  }

  function el(tag, props = {}, children = []) {
    const e = document.createElement(tag);
    Object.assign(e, props);
    for (const c of children) e.append(c);
    return e;
  }

  const shuffle = (a) => {
    a = [...a];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  // 转盘上只显示主店名：去掉「(国贸店)」这类分店后缀
  const clip = (s, n) => {
    s = s.replace(/[（(].*$/, '').trim() || s;
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  // ---------- 转盘 ----------
  /**
   * 在 canvas 上画转盘。getSlices() 每次绘制时取当前的格子（[{ name, fav }]），
   * emptyText 是没有格子时显示的提示。
   */
  function createWheel(canvas, getSlices, emptyText = '') {
    const ctx = canvas.getContext('2d');
    let rotation = 0;

    function draw() {
      const size = canvas.clientWidth;
      if (size < 20) return; // 页面隐藏/尚未布局时跳过，等 ResizeObserver 再触发
      const slices = getSlices();
      const c = size / 2;
      const r = c - 6;
      ctx.clearRect(0, 0, size, size);
      const n = slices.length;

      ctx.save();
      ctx.translate(c, c);
      if (!n) {
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fillStyle = '#e7d9c8';
        ctx.fill();
        ctx.fillStyle = '#8a7968';
        ctx.font = '16px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(emptyText, 0, 6);
        ctx.restore();
        return;
      }
      ctx.rotate(rotation);
      const step = (Math.PI * 2) / n;
      for (let i = 0; i < n; i++) {
        const a0 = -Math.PI / 2 + i * step;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, a0, a0 + step);
        ctx.closePath();
        let ci = i % COLORS.length;
        if (i === n - 1 && ci === 0 && n > 1) ci = 1; // 避免最后一格和第一格同色
        ctx.fillStyle = COLORS[ci];
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.save();
        ctx.rotate(a0 + step / 2);
        ctx.textAlign = 'right';
        ctx.fillStyle = '#3b2a1a';
        const sl = slices[i];
        ctx.font = `600 ${n > 12 ? 12 : n > 8 ? 13 : 15}px "PingFang SC","Microsoft YaHei",sans-serif`;
        ctx.fillText((sl.fav ? '★' : '') + clip(sl.name, n > 12 ? 6 : 8), r - 14, 5);
        ctx.restore();
      }
      ctx.restore();

      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 6;
      ctx.stroke();
    }

    function resize() {
      const size = canvas.clientWidth;
      if (size < 20) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = canvas.height = Math.round(size * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    }

    /** 指针（正上方）落在第 index 格中心附近时的角度（带随机抖动） */
    function targetAngle(index) {
      const step = (Math.PI * 2) / getSlices().length;
      return -((index + 0.5) * step) + (Math.random() - 0.5) * step * 0.7;
    }

    /** 转到第 index 格，返回 Promise。dur 毫秒 */
    function animateTo(index, dur = 4800) {
      return new Promise((resolve) => {
        const twoPi = Math.PI * 2;
        const start = rotation;
        const base = (((targetAngle(index) - start) % twoPi) + twoPi) % twoPi;
        const delta = base + twoPi * (5 + Math.floor(Math.random() * 2));
        const t0 = performance.now();
        const ease = (t) => 1 - Math.pow(1 - t, 4);
        (function frame(now) {
          const t = Math.min(1, (now - t0) / dur);
          rotation = start + delta * ease(t);
          draw();
          if (t < 1) requestAnimationFrame(frame);
          else {
            rotation %= twoPi;
            resolve();
          }
        })(t0);
      });
    }

    /** 不转，直接停在第 index 格（中途进房间的人用） */
    function jumpTo(index) {
      rotation = targetAngle(index);
      draw();
    }

    new ResizeObserver(resize).observe(canvas);
    resize();
    return { draw, resize, animateTo, jumpTo };
  }

  // ---------- 导航 ----------
  // 手机：先直接调起高德 App；没装（页面没被切走）就退回高德网页版。
  // 微信里会拦截 App 跳转，直接用网页版（网页会引导「在浏览器打开」再调起 App）。
  const UA = navigator.userAgent;
  const IS_WECHAT = /MicroMessenger/i.test(UA);
  const IS_IOS = /iPhone|iPad|iPod/i.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const IS_ANDROID = /Android/i.test(UA);
  // 高德 App 的出行方式编号：0 驾车、2 步行、3 骑行
  const APP_MODE = { car: 0, walk: 2, ride: 3 };

  function navUrls(p, mode) {
    const name = encodeURIComponent(p.name);
    // 坐标本来就是高德坐标系（GCJ-02）：App 里 dev=0，网页里 coordinate=gaode，都不再偏移
    const q = `sourceApplication=eatwhat&dlat=${p.lat}&dlon=${p.lng}&dname=${name}&dev=0&t=${APP_MODE[mode]}`;
    return {
      app: IS_IOS ? `iosamap://path?${q}` : `amapuri://route/plan/?${q}`,
      web: `https://uri.amap.com/navigation?to=${p.lng},${p.lat},${name}&mode=${mode}&coordinate=gaode&callnative=1&src=eatwhat`,
    };
  }

  function openNav(p, mode) {
    const { app, web } = navUrls(p, mode);
    if (IS_WECHAT || !(IS_IOS || IS_ANDROID)) {
      // 电脑：新标签页打开网页导航；微信：当前页打开
      if (IS_WECHAT) location.href = web;
      else window.open(web, '_blank', 'noopener');
      return;
    }
    // 调起成功时页面会被切到后台；1.5 秒后还在前台，说明没装高德，退回网页版
    let left = false;
    const markLeft = () => {
      if (document.hidden) left = true;
    };
    document.addEventListener('visibilitychange', markLeft);
    window.addEventListener('pagehide', markLeft);
    window.addEventListener('blur', markLeft);
    setTimeout(() => {
      document.removeEventListener('visibilitychange', markLeft);
      window.removeEventListener('pagehide', markLeft);
      window.removeEventListener('blur', markLeft);
      if (!left && !document.hidden) location.href = web;
    }, 1500);
    location.href = app;
  }

  // ---------- 结果卡片 ----------
  /** 在 box 里渲染一家店：店名、类型评分人均、距离、地址、电话、导航按钮 */
  function renderPoi(box, p, title = '🎉 ') {
    box.textContent = '';
    box.append(el('h2', { textContent: title + p.name }));
    const lines = [
      p.fav && '★ 你常去的店',
      [p.type, p.rating && '⭐' + p.rating, p.cost && '人均 ¥' + p.cost].filter(Boolean).join(' · '),
      p.distance && `距离约 ${p.distance} 米`,
      p.address,
      p.tel && `电话：${p.tel}`,
    ].filter(Boolean);
    for (const l of lines) box.append(el('p', { textContent: l }));
    if (p.lng && p.lat) {
      // 近的默认步行，远一点默认骑行
      const best = Number(p.distance) > 1200 ? 'ride' : 'walk';
      const nav = el('div', { className: 'nav-btns' });
      for (const [mode, label] of [['walk', '🚶 步行'], ['ride', '🚲 骑行'], ['car', '🚗 驾车']]) {
        const b = el('button', { className: mode === best ? '' : 'ghost', textContent: label });
        b.onclick = () => openNav(p, mode);
        nav.append(b);
      }
      box.append(el('p', { className: 'muted small nav-tip', textContent: '用高德地图导航：' }), nav);
    }
  }

  // ---------- 浏览器本地存储（只做个人便利，读写失败也不影响使用）----------
  const store = {
    get(k) {
      try {
        return localStorage.getItem(k);
      } catch {
        return null;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(k, v);
      } catch {}
    },
  };

  window.EatWhat = { api, toast, onEnter, el, shuffle, clip, createWheel, openNav, renderPoi, store };
})();
