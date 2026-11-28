(function () {
  "use strict";

  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var samples = {
    youtube: {
      platform: "YouTube",
      icon: "/assets/youtube-logo.svg",
      url: "youtube.com/watch?v=dQw…",
      title: "Видео: разбор патча",
      duration: "48:12",
      revealAll: true,
      clips: [
        { at: 6, time: "2:58", dur: "0:29", title: "Завязка" },
        { at: 16, time: "7:40", dur: "0:34", title: "Спорный момент" },
        { at: 28, time: "13:28", dur: "0:36", title: "Разбор кадра" },
        { at: 40, time: "19:05", dur: "0:41", title: "Главный тезис" },
        { at: 52, time: "24:52", dur: "0:32", title: "На практике" },
        { at: 70, time: "33:40", dur: "0:28", title: "Итог патча" },
        { at: 88, time: "42:22", dur: "0:30", title: "Выводы" },
      ],
    },
    twitch: {
      platform: "Twitch",
      icon: "/assets/twitch-logo.svg",
      url: "twitch.tv/videos/22…",
      title: "VOD: вечерний эфир",
      duration: "3:12:08",
      revealAll: true,
      clips: [
        { at: 8, time: "0:14:20", dur: "0:29", title: "Старт катки" },
        { at: 22, time: "0:41:02", dur: "0:38", title: "Клач" },
        { at: 36, time: "1:02:18", dur: "0:33", title: "Тимфайт" },
        { at: 50, time: "1:18:40", dur: "0:45", title: "Фейл → смех" },
        { at: 64, time: "1:54:07", dur: "0:31", title: "Камбэк" },
        { at: 78, time: "2:28:44", dur: "0:36", title: "Барон" },
        { at: 91, time: "2:50:11", dur: "0:32", title: "Финал катки" },
      ],
    },
    reels: {
      platform: "Reels",
      icon: "/assets/instagram-logo.svg",
      url: "instagram.com/reel/C…",
      mode: "save",
      quality: "1080×1920 · MP4",
    },
    tiktok: {
      platform: "TikTok",
      icon: "/assets/tiktok-logo.svg",
      url: "tiktok.com/@…/video/…",
      mode: "save",
      quality: "1080×1920 · MP4",
    },
  };

  var current = "youtube";
  var timers = [];

  // На узком экране таймлайн показывает не все нарезки: семь подписей там
  // слипаются, а карточек всё равно видно три. Брейкпоинт тот же, что в CSS.
  var COMPACT_CLIPS = 3;
  var COMPACT_INSET = 12;
  var compactQuery = window.matchMedia ? window.matchMedia("(max-width: 800px)") : null;

  function isCompact() {
    return !!(compactQuery && compactQuery.matches);
  }

  // Первая, средняя и последняя, равномерно по всей длине таймлайна.
  function sampleView(sample) {
    var clips = (sample && sample.clips) || [];
    if (!isCompact() || clips.length <= COMPACT_CLIPS) return sample;
    var picked = [];
    for (var k = 0; k < COMPACT_CLIPS; k++) {
      var clip = clips[Math.round((k * (clips.length - 1)) / (COMPACT_CLIPS - 1))];
      picked.push({
        at: COMPACT_INSET + (k * (100 - 2 * COMPACT_INSET)) / (COMPACT_CLIPS - 1),
        time: clip.time,
        dur: clip.dur,
        title: clip.title,
      });
    }
    var view = {};
    for (var key in sample) view[key] = sample[key];
    view.clips = picked;
    return view;
  }

  function defaultSelected(clips) {
    // На широком экране выделена пятая из семи, на узком — средняя из трёх.
    return clips.length > COMPACT_CLIPS ? 4 : Math.floor((clips.length - 1) / 2);
  }

  var MARK_COLORS = [
    "#a3e635",
    "#38bdf8",
    "#f472b6",
    "#fb923c",
    "#c084fc",
    "#2dd4bf",
    "#facc15",
  ];

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function clearTimers() {
    timers.forEach(function (id) {
      window.clearTimeout(id);
    });
    timers = [];
  }

  function later(fn, ms) {
    if (reduceMotion) {
      fn();
      return;
    }
    timers.push(window.setTimeout(fn, ms));
  }

  function setActiveSample(id) {
    document.querySelectorAll("[data-sample]").forEach(function (btn) {
      var on = btn.getAttribute("data-sample") === id;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function playheadAt(sample, revealed, selected) {
    if (selected >= 0 && sample.clips[selected]) return sample.clips[selected].at;
    if (!revealed) return 0;
    if (revealed >= sample.clips.length) {
      var i = Math.max(0, defaultSelected(sample.clips));
      return sample.clips[i].at;
    }
    return sample.clips[revealed - 1].at;
  }

  function renderYtRail(sample, playhead) {
    var rail = $("#clipperYtRail");
    if (!rail || !sample.clips.length) return;
    rail.innerHTML = "";

    var clips = sample.clips;
    var edges = [0];
    clips.forEach(function (clip) {
      edges.push(clip.at);
    });
    edges.push(100);

    for (var i = 0; i < edges.length - 1; i++) {
      var start = edges[i];
      var end = edges[i + 1];
      var gap = i < edges.length - 2 ? 0.55 : 0;
      var width = Math.max(0.4, end - start - gap);
      var seg = document.createElement("div");
      seg.className = "clipper-yt-seg";
      seg.style.left = start + "%";
      seg.style.width = width + "%";

      var fill = document.createElement("div");
      fill.className = "clipper-yt-seg__fill";
      var filled = 0;
      if (playhead >= end - gap) filled = 100;
      else if (playhead > start) filled = ((playhead - start) / Math.max(0.01, end - start)) * 100;
      fill.style.width = filled + "%";
      seg.appendChild(fill);
      rail.appendChild(seg);
    }

    var knob = document.createElement("div");
    knob.className = "clipper-yt-knob";
    knob.style.left = playhead + "%";
    rail.appendChild(knob);
  }

  function renderTimeline(sample, revealed, selected) {
    var marks = $("#clipperTimelineMarks");
    if (!marks || !sample.clips) return;
    var sel = typeof selected === "number" ? selected : -1;
    while (marks.children.length > revealed) {
      marks.removeChild(marks.lastChild);
    }
    sample.clips.forEach(function (clip, i) {
      if (i >= revealed) return;
      if (marks.children[i]) return;
      var mark = document.createElement("button");
      mark.type = "button";
      mark.className = "clipper-mark";
      mark.style.left = clip.at + "%";
      mark.dataset.index = String(i);
      mark.dataset.at = String(clip.at);
      mark.setAttribute("aria-label", clip.time + " · " + clip.title);
      mark.innerHTML = "<span>" + clip.time + "</span>";
      marks.appendChild(mark);
    });
    Array.prototype.forEach.call(marks.children, function (el, i) {
      el.classList.toggle("is-on", i === sel);
    });
    renderYtRail(sample, playheadAt(sample, revealed, sel));
  }

  function resetSaveStage() {
    var stage = $("#clipperSave");
    var caption = $("#clipperIphoneCaption");
    if (!stage) return;
    stage.classList.remove("is-out", "is-spread", "is-dl", "is-done");
    if (caption) caption.textContent = "Скачиваем…";
  }

  function playSaveStage() {
    var stage = $("#clipperSave");
    var caption = $("#clipperIphoneCaption");
    if (!stage) return;
    var keepPhone = stage.classList.contains("is-out");
    stage.classList.remove("is-spread", "is-dl", "is-done");
    if (caption) caption.textContent = "Скачиваем…";
    if (reduceMotion) {
      stage.classList.add("is-out", "is-spread", "is-done");
      if (caption) caption.textContent = "Сохранено";
      return;
    }
    later(function () {
      stage.classList.add("is-out", "is-dl");
    }, keepPhone ? 60 : 40);
    later(function () {
      stage.classList.add("is-spread");
    }, keepPhone ? 220 : 400);
    later(function () {
      stage.classList.remove("is-dl");
      stage.classList.add("is-done");
      if (caption) caption.textContent = "Сохранено";
    }, keepPhone ? 1100 : 1280);
  }

  function makePhoneCard(clip, i, selected) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "clipper-phone" + (selected ? " is-selected" : "");
    card.style.setProperty("--phone-accent", MARK_COLORS[i % MARK_COLORS.length]);
    card.style.animationDelay = i * 55 + "ms";
    card.dataset.index = String(i);
    card.innerHTML =
      '<span class="clipper-phone__ratio">9:16</span>' +
      '<span class="clipper-phone__play" aria-hidden="true"></span>' +
      '<span class="clipper-phone__meta">' +
      "<strong>" +
      clip.title +
      "</strong>" +
      "<small>" +
      clip.time +
      " · " +
      clip.dur +
      "</small></span>";
    return card;
  }

  function renderPhones(sample, revealed, selected) {
    var row = $("#clipperPhones");
    if (!row || !sample.clips) return;
    row.dataset.clipCount = String(sample.clips.length);
    while (row.children.length > revealed) {
      row.removeChild(row.lastChild);
    }
    sample.clips.forEach(function (clip, i) {
      if (i >= revealed) return;
      var existing = row.children[i];
      if (!existing) {
        row.appendChild(makePhoneCard(clip, i, i === selected));
        return;
      }
      existing.classList.toggle("is-selected", i === selected);
    });
  }

  function selectClip(index) {
    document.querySelectorAll(".clipper-mark").forEach(function (el, i) {
      el.classList.toggle("is-on", i === index);
    });
    document.querySelectorAll(".clipper-phone").forEach(function (el, i) {
      el.classList.toggle("is-selected", i === index);
    });
    var sample = sampleView(samples[current]);
    if (sample && sample.clips) {
      renderYtRail(sample, playheadAt(sample, sample.clips.length, index));
    }
  }

  function setCapsule(sample) {
    var urlEl = $("#clipperUrl");
    var icon = $("#clipperPlatIcon");
    var label = $("#clipperPlatLabel");
    if (icon) icon.src = sample.icon;
    if (label) label.textContent = sample.platform;
    if (urlEl) urlEl.textContent = sample.url;
  }

  function clearClipStage() {
    var marks = $("#clipperTimelineMarks");
    var phones = $("#clipperPhones");
    var rail = $("#clipperYtRail");
    if (marks) marks.innerHTML = "";
    if (phones) phones.innerHTML = "";
    if (rail) rail.innerHTML = "";
  }

  function playClipStage(sample) {
    if (sample.revealAll) {
      var sel = defaultSelected(sample.clips);
      renderTimeline(sample, sample.clips.length, sel);
      renderPhones(sample, sample.clips.length, sel);
      selectClip(sel);
      return;
    }
    sample.clips.forEach(function (clip, i) {
      later(function () {
        renderTimeline(sample, i + 1, i);
        renderPhones(sample, i + 1, i);
      }, 360 + i * 480);
    });
  }

  function runSample(id) {
    var sample = samples[id];
    if (!sample) return;
    var fromSave = current && samples[current] && samples[current].mode === "save";
    var toSave = sample.mode === "save";
    current = id;
    clearTimers();
    setActiveSample(id);
    setCapsule(sample);

    var board = document.querySelector(".clipper-board");
    var timeline = $("#clipperTimeline");
    if (board) board.classList.toggle("is-save", toSave);

    if (toSave) {
      later(function () {
        if (!fromSave) resetSaveStage();
        playSaveStage();
      }, fromSave || reduceMotion ? 40 : 280);
      return;
    }

    if (timeline) timeline.setAttribute("data-platform", id);
    later(function () {
      resetSaveStage();
    }, 420);

    clearClipStage();
    playClipStage(sampleView(sample));
  }

  function bindClipper() {
    document.querySelectorAll("[data-sample]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        runSample(btn.getAttribute("data-sample"));
      });
    });

    var timeline = $("#clipperTimeline");
    var phones = $("#clipperPhones");
    if (timeline) {
      timeline.addEventListener("click", function (e) {
        var mark = e.target.closest(".clipper-mark");
        if (!mark) return;
        selectClip(Number(mark.dataset.index));
      });
    }
    if (phones) {
      phones.addEventListener("click", function (e) {
        var card = e.target.closest(".clipper-phone");
        if (!card) return;
        selectClip(Number(card.dataset.index));
      });
    }

    // Rebuild the demo when the screen crosses the breakpoint.
    if (compactQuery) {
      var onCompactChange = function () {
        var sample = samples[current];
        if (sample && sample.clips) runSample(current);
      };
      if (compactQuery.addEventListener) {
        compactQuery.addEventListener("change", onCompactChange);
      } else if (compactQuery.addListener) {
        compactQuery.addListener(onCompactChange);
      }
    }
  }

  function bindFaq() {
    document.querySelectorAll(".faq-item").forEach(function (item) {
      var summary = item.querySelector("summary");
      if (!summary) return;
      summary.addEventListener("click", function () {
        document.querySelectorAll(".faq-item").forEach(function (other) {
          if (other !== item) other.removeAttribute("open");
        });
      });
    });
  }

  function reveal() {
    var nodes = document.querySelectorAll("[data-reveal]");
    if (reduceMotion || !("IntersectionObserver" in window)) {
      nodes.forEach(function (el) {
        el.classList.add("is-in");
      });
      return;
    }
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" }
    );
    nodes.forEach(function (el) {
      io.observe(el);
    });
  }

  function fitOneLineTexts() {
    var targets = [
      {
        el: ".marketing-hero__lead",
        container: ".marketing-hero",
        maxPx: 18,
        minPx: 10,
        cssVar: "--hero-lead-size",
      },
      {
        el: "#demo-title",
        container: "#demo-title",
        maxPx: 38.4,
        minPx: 11,
        cssVar: "--section-title-one-line-size",
        // Ниже этой величины одна строка нечитаема — разрешаем перенос.
        wrapBelow: 20,
      },
    ];

    var pending = 0;
    var observed = new Set();

    function fitEl(cfg) {
      var lead = document.querySelector(cfg.el);
      if (!lead) return;

      // Когда текст влезает, scrollWidth == clientWidth, поэтому бюджет без
      // запаса: запас -4 делал ужатие бесконечным (scrollWidth всегда больше).
      var budget = Math.floor(lead.clientWidth);
      if (budget < 1) return;

      lead.style.removeProperty("font-size");
      if (cfg.cssVar) lead.style.removeProperty(cfg.cssVar);

      var size = cfg.maxPx;
      lead.style.fontSize = size + "px";

      while (lead.scrollWidth > budget && size > cfg.minPx) {
        size -= 0.25;
        lead.style.fontSize = size + "px";
      }

      lead.style.removeProperty("font-size");
      if (cfg.wrapBelow && size < cfg.wrapBelow) {
        // Узкий экран: однострочный ужатый текст мельче читаемого — переносим.
        lead.classList.add("is-wrap");
        if (cfg.cssVar) lead.style.removeProperty(cfg.cssVar);
        return;
      }
      lead.classList.remove("is-wrap");
      if (cfg.cssVar) lead.style.setProperty(cfg.cssVar, size + "px");
    }

    function fitAll() {
      if (pending) window.cancelAnimationFrame(pending);
      pending = window.requestAnimationFrame(function () {
        pending = 0;
        targets.forEach(fitEl);
      });
    }

    targets.forEach(function (cfg) {
      var node = document.querySelector(cfg.el) || document.querySelector(cfg.container);
      if (!node || observed.has(node)) return;
      observed.add(node);
      if ("ResizeObserver" in window) {
        new ResizeObserver(fitAll).observe(node);
      }
    });

    fitAll();

    // ResizeObserver не всегда ловит смену viewport — дублируем обычным resize.
    window.addEventListener("resize", fitAll);

    window.addEventListener("orientationchange", function () {
      window.setTimeout(fitAll, 80);
    });

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(fitAll).catch(function () {});
    }
  }

  function bindMarketingMenu() {
    var toggle = document.getElementById("marketingMenu");
    var drawer = document.getElementById("marketingDrawer");
    if (!toggle || !drawer) return;

    function setOpen(open) {
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      drawer.hidden = !open;
    }

    toggle.addEventListener("click", function () {
      setOpen(drawer.hidden);
    });

    drawer.querySelectorAll("a[href]").forEach(function (link) {
      link.addEventListener("click", function () {
        setOpen(false);
      });
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !drawer.hidden) setOpen(false);
    });
  }

  // --- Pixel hero ------------------------------------------------------------
  // The picture is a fixed 185×200 grid of thick pixels, scaled to whole device
  // pixels so it stays crisp on any screen. A long video is being cut into
  // vertical clips: the playhead runs along the timeline, and every cut it
  // passes lights up the next phone.

  var ART = {
    w: 185,
    h: 200,
    loop: 9000,
    ground: 152,
    cuts: [0.3, 0.55, 0.8],
    colors: [
      "#101010",
      "#181818",
      "#222222",
      "#2e2e2e",
      "#3d3d3d",
      "#5a5a5a",
      "#8a8a8a",
      "#ededed",
      "#ff6b54",
    ],
    // Shades are indices into colors; -1 leaves the page background visible.
    dark: 0,
    body: 1,
    sky: 2,
    line: 3,
    edge: 4,
    mid: 5,
    light: 6,
    ink: 7,
    accent: 8,
    bayer: [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5],
  };
  var ART_CHEVRON = ["#..", ".#.", "..#", ".#.", "#.."];
  var ART_PLAY = ["#..", "##.", "###", "##.", "#.."];
  var artGrid = new Int8Array(ART.w * ART.h);
  var artStars = [];

  ART.rgb = ART.colors.map(function (hex) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  });

  for (var star = 0; star < 46; star++) {
    artStars.push({
      x: Math.floor(artHash(star, 1) * ART.w),
      y: Math.floor(artHash(star, 2) * 120),
      phase: artHash(star, 3) * 6.28,
      speed: 0.6 + artHash(star, 4) * 1.4,
    });
  }

  function artHash(x, y) {
    var s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
    return s - Math.floor(s);
  }

  function artRidge(x, seed) {
    var i = Math.floor(x);
    var f = x - i;
    var a = artHash(i, seed);
    var b = artHash(i + 1, seed);
    f = f * f * (3 - 2 * f);
    return a + (b - a) * f;
  }

  function artSet(x, y, c) {
    if (x >= 0 && y >= 0 && x < ART.w && y < ART.h) artGrid[y * ART.w + x] = c;
  }

  function artRect(x, y, w, h, c) {
    for (var j = 0; j < h; j++) {
      for (var i = 0; i < w; i++) artSet(x + i, y + j, c);
    }
  }

  function artOutline(x, y, w, h, c) {
    artRect(x, y, w, 1, c);
    artRect(x, y + h - 1, w, 1, c);
    artRect(x, y, 1, h, c);
    artRect(x + w - 1, y, 1, h, c);
  }

  function artBlit(rows, x, y, c) {
    for (var j = 0; j < rows.length; j++) {
      for (var i = 0; i < rows[j].length; i++) {
        if (rows[j].charAt(i) === "#") artSet(x + i, y + j, c);
      }
    }
  }

  // Ordered dithering: a value between 0 and 1 becomes two neighbouring shades.
  function artShade(x, y, value) {
    return value > ART.bayer[(y & 3) * 4 + (x & 3)] / 16 ? 1 : 0;
  }

  function artBackground() {
    for (var y = 0; y < ART.h; y++) {
      for (var x = 0; x < ART.w; x++) {
        var dx = (x - 112) / 118;
        var dy = (y - 112) / 128;
        var glow = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy));
        var v = glow * glow * 3 - 0.55 + (artHash(x, y) - 0.5) * 0.12;
        var c;
        if (y >= ART.ground) {
          c = y === ART.ground ? ART.line : artHash(x, y) > 0.88 ? ART.body : ART.dark;
        } else if (v < 1) {
          c = v > ART.bayer[(y & 3) * 4 + (x & 3)] / 16 ? ART.dark : -1;
        } else {
          c = Math.min(ART.sky, Math.floor(v) - 1 + artShade(x, y, v - Math.floor(v)));
        }
        artGrid[y * ART.w + x] = c;
      }
    }
  }

  function artClouds(t) {
    for (var n = 0; n < 3; n++) {
      var span = ART.w + 90;
      var cx = span - ((t * (4 + n * 2.5) + n * 131) % span) - 45;
      var cy = 30 + n * 27;
      for (var j = -4; j <= 4; j++) {
        var half = 17 * Math.sqrt(1 - (j * j) / 20) * (0.7 + 0.6 * artRidge(n * 9 + j, 5));
        for (var i = -20; i <= 20; i++) {
          if (Math.abs(i) > half) continue;
          if (artShade(cx + i, cy + j, 1 - Math.abs(i) / half)) {
            artSet(Math.round(cx + i), cy + j, ART.dark);
          }
        }
      }
    }
  }

  function artStars(t) {
    for (var i = 0; i < artStars.length; i++) {
      var s = artStars[i];
      var twinkle = Math.sin(t * s.speed + s.phase);
      if (twinkle > -0.3) artSet(s.x, s.y, twinkle > 0.55 ? ART.mid : ART.edge);
    }
  }

  function artMonitor(p, t) {
    var mx = 6;
    var my = 92;
    var mw = 96;
    var mh = 56;
    var sx = mx + 3;
    var sy = my + 3;
    var sw = mw - 6;
    var sh = 42;
    var hx = sx + 36;
    var hy = sy + 7;
    var i;
    var j;
    var k;

    artRect(mx, my, mw, mh, ART.dark);
    artOutline(mx, my, mw, mh, ART.edge);
    artRect(mx + 44, my + mh, 8, ART.ground - (my + mh), ART.line);
    artRect(mx + 36, ART.ground - 1, 24, 1, ART.line);

    // The video itself: a talking head in a ring light, with burnt-in subtitles.
    for (j = 0; j < sh; j++) {
      for (i = 0; i < sw; i++) {
        var lx = (i - 40) / 34;
        var ly = (j - 16) / 26;
        var lamp = lx * lx + ly * ly < 1;
        artSet(sx + i, sy + j, artShade(i, j, lamp ? 0.7 : 0.22) ? ART.sky : ART.body);
      }
    }

    artRect(hx, hy, 11, 12, ART.light);
    artRect(hx, hy, 11, 2, ART.mid);
    artRect(hx, hy, 1, 4, ART.mid);
    artRect(hx + 10, hy, 1, 4, ART.mid);
    artSet(hx + 3, hy + 5, ART.dark);
    artSet(hx + 7, hy + 5, ART.dark);
    artRect(hx + 3, hy + 9, 5, Math.floor(t * 5) % 3 ? 1 : 2, ART.mid);

    // Headphones with a drop of the brand colour.
    artRect(hx - 1, hy - 1, 13, 1, ART.mid);
    artRect(hx - 2, hy + 3, 2, 4, ART.mid);
    artRect(hx + 11, hy + 3, 2, 4, ART.mid);
    artSet(hx - 2, hy + 4, ART.accent);
    artSet(hx + 12, hy + 4, ART.accent);

    artRect(hx - 10, hy + 13, 31, 14, ART.dark);
    artRect(hx - 10, hy + 13, 31, 1, ART.mid);
    artRect(hx + 3, hy + 14, 5, 2, ART.body);

    artRect(sx + 60, sy + 12, 1, 22, ART.mid);
    artRect(sx + 59, sy + 9, 3, 3, ART.light);

    artRect(sx + 10, sy + 36, 24, 2, ART.ink);
    artRect(sx + 38, sy + 36, 22, 2, ART.ink);

    // Cut marks take the accent once the playhead has passed them.
    var phx = sx + Math.round(p * (sw - 1));
    for (k = 0; k < ART.cuts.length; k++) {
      var cutX = sx + Math.round(ART.cuts[k] * (sw - 1));
      var passed = p >= ART.cuts[k];
      for (j = 0; j < sh; j += 4) {
        artRect(cutX, sy + j, 1, 2, passed ? ART.accent : ART.mid);
      }
      artRect(cutX, my + mh - 7, 1, 4, passed ? ART.accent : ART.light);
    }

    artRect(phx, sy, 1, sh, ART.ink);
    artRect(sx + 2, my + mh - 6, sw - 4, 2, ART.body);
    artRect(sx + 2, my + mh - 6, Math.round(p * (sw - 5)), 2, ART.mid);
    artRect(phx - 1, my + mh - 7, 3, 4, ART.ink);
    artSet(mx + mw - 5, my + mh - 4, ART.accent);
  }

  function artChevrons(t) {
    var pulse = Math.floor(t / 0.42) % 4;
    for (var k = 0; k < 3; k++) {
      artBlit(ART_CHEVRON, 105 + k * 4, 122, k === pulse ? ART.light : ART.line);
    }
  }

  function artPhone(x, y, lit) {
    var i;
    var j;
    artRect(x + 1, y + 1, 13, 25, ART.dark);
    artOutline(x, y, 15, 27, lit ? ART.light : ART.line);
    // Missing corner pixels round the frame off.
    artSet(x, y, -1);
    artSet(x + 14, y, -1);
    artSet(x, y + 26, -1);
    artSet(x + 14, y + 26, -1);
    artRect(x + 6, y + 2, 3, 1, lit ? ART.mid : ART.line);
    artRect(x + 5, y + 24, 5, 1, lit ? ART.mid : ART.line);

    if (!lit) {
      artBlit(ART_PLAY, x + 6, y + 10, ART.line);
      return;
    }

    for (j = 1; j <= 25; j++) {
      for (i = 1; i <= 13; i++) {
        var lx = (i - 7) / 10;
        var ly = (j - 9) / 14;
        var lamp = lx * lx + ly * ly < 1;
        artSet(x + i, y + j, artShade(x + i, y + j, lamp ? 0.65 : 0.2) ? ART.body : ART.dark);
      }
    }
    artRect(x + 5, y + 6, 7, 7, ART.light);
    artRect(x + 5, y + 6, 7, 1, ART.mid);
    artSet(x + 6, y + 9, ART.dark);
    artSet(x + 9, y + 9, ART.dark);
    artRect(x + 3, y + 14, 11, 9, ART.line);
    artRect(x + 3, y + 14, 11, 1, ART.mid);
    artRect(x + 4, y + 21, 9, 1, ART.ink);
    artRect(x + 6, y + 23, 5, 1, ART.ink);
    artRect(x + 11, y + 3, 2, 2, ART.accent);
  }

  function artProgress(t) {
    if (reduceMotion) return 1;
    return Math.min(1, ((t % ART.loop) / ART.loop) / 0.82);
  }

  // Seconds since the playhead passed a cut; negative before it.
  function artSince(p, cut) {
    return ((p - cut) * ART.loop * 0.82) / 1000;
  }

  function paintHeroArt(image, t) {
    var p = artProgress(t);
    var k;
    artGrid.fill(-1);
    artBackground();
    artClouds(t);
    artStars(t);
    artMonitor(p, t);
    artChevrons(t);

    for (k = 0; k < 3; k++) {
      var since = artSince(p, ART.cuts[k]);
      // A phone hops when its clip is cut; a sparkle marks the cut on the video.
      var hop = since < 0 ? 0 : since < 0.16 ? -4 : since < 0.3 ? -2 : 0;
      artPhone(119 + k * 22, 125 + hop, since >= 0);
      if (since >= 0 && since < 0.28) {
        var cutX = 9 + Math.round(ART.cuts[k] * 89);
        artRect(cutX - 1, 89, 3, 1, ART.ink);
        artRect(cutX, 88, 1, 3, ART.ink);
      }
    }

    var data = image.data;
    for (var n = 0; n < artGrid.length; n++) {
      var o = n * 4;
      var c = artGrid[n];
      if (c < 0) {
        data[o + 3] = 0;
        continue;
      }
      var rgb = ART.rgb[c];
      data[o] = rgb[0];
      data[o + 1] = rgb[1];
      data[o + 2] = rgb[2];
      data[o + 3] = 255;
    }
  }

  function setupHeroArt() {
    var canvas = document.querySelector(".hero-art");
    var hero = document.querySelector(".marketing-hero");
    if (!canvas || !hero || !canvas.getContext) return;

    var ctx = canvas.getContext("2d");
    var image = ctx.createImageData(ART.w, ART.h);
    var onScreen = !("IntersectionObserver" in window);
    var frame = 0;
    var last = -1e9;
    var started = performance.now() - ART.loop * 0.62;

    canvas.width = ART.w;
    canvas.height = ART.h;

    // Whole device pixels per art pixel keep the grid crisp on any screen.
    function fit() {
      var dpr = window.devicePixelRatio || 1;
      var wide = window.innerWidth >= 1024;
      var room = wide
        ? Math.min(hero.clientWidth * 0.52, 560, hero.clientWidth - 504)
        : Math.min(hero.clientWidth, 480);
      var step = Math.max(1, Math.floor((room * dpr) / ART.w));
      canvas.style.width = (ART.w * step) / dpr + "px";
      canvas.style.height = (ART.h * step) / dpr + "px";
    }

    function draw(now) {
      paintHeroArt(image, (now - started) / 1000);
      ctx.putImageData(image, 0, 0);
    }

    function tick(now) {
      frame = 0;
      if (!onScreen || document.hidden) return;
      // Ten frames a second is plenty for pixel art and keeps the page cool.
      if (now - last > 100) {
        last = now;
        draw(now);
      }
      frame = window.requestAnimationFrame(tick);
    }

    function kick() {
      if (reduceMotion || frame || !onScreen || document.hidden) return;
      frame = window.requestAnimationFrame(tick);
    }

    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          onScreen = entry.isIntersecting;
        });
        kick();
      }).observe(canvas);
    }

    window.addEventListener("resize", fit);
    document.addEventListener("visibilitychange", kick);

    fit();
    draw(performance.now());
    kick();
  }

  document.addEventListener("DOMContentLoaded", function () {
    document.documentElement.classList.add("js");
    fitOneLineTexts();
    setupHeroArt();
    bindMarketingMenu();
    bindFaq();
    reveal();
    bindClipper();
    runSample("youtube");
  });
})();