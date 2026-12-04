#!/usr/bin/env python3
"""
HomeCrew · генератор спрайтов котов.

Как это устроено:
  palette.json     — какие цвета у каждого кота (символ карты → цвет)
  manifest.json    — контракт с приложением: клипы, строки в sheet, скорость, звуки
  src/base/*.txt   — пиксельные карты базового кота, один файл = один клип
  tools/build_sprites.py (этот файл) — проверяет всё это и собирает картинки

Сейчас (шаг 2) скрипт:
  1. проверяет palette.json и manifest.json на ошибки;
  2. читает нарисованные клипы и считает, сколько кадров уже готово;
  3. собирает превью контракта preview/contract.html: вся команда в своих
     окрасах на базовом коте, палитры, таблица клипов и состояний.
На шаге 3 сюда добавится сборка cats/<id>/sheet.png.

Запуск (из корня репозитория):
    python3 packages/sprites/tools/build_sprites.py
Нужен Pillow:  pip install pillow
"""

import base64
import io
import json
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent  # packages/sprites
SRC = ROOT / "src" / "base"
PREVIEW = ROOT / "preview"

ROLES = {
    "lead": "Тимлид", "dev": "Девелопер", "design": "Дизайнер", "sec": "Безопасник",
    "life": "Лайф-менеджер", "legal": "Юрист", "acc": "Бухгалтер",
}

# Кандидаты цветов ошейника (Claude, Codex) для выбора на шаге 2.
COLLAR_PAIRS = [
    ("коралл / синий", "#F2555A", "#3B82F6"),
    ("фиолетовый / бирюзовый", "#8B5CF6", "#14B8A6"),
    ("малиновый / зелёный", "#EC4899", "#22C55E"),
]


class BuildError(Exception):
    pass


# ---------------------------------------------------------------------------
# Загрузка и проверки
# ---------------------------------------------------------------------------
def load_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise BuildError(f"{path.name}: ошибка JSON в строке {e.lineno}: {e.msg}")


def parse_hex(h, where):
    s = h.lstrip("#")
    if len(s) != 6 or any(c not in "0123456789abcdefABCDEF" for c in s):
        raise BuildError(f"{where}: {h!r} — не цвет вида #RRGGBB")
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), 255)


def resolve_palette(pal):
    """Для каждого кота: символ → RGBA. Разворачивает ссылки вида "@B"."""
    legend = pal["legend"]
    key = parse_hex(pal["collarKey"], "palette.collarKey")
    shared = {s: parse_hex(v, f"palette.shared.{s}") for s, v in pal["shared"].items()}
    if shared.get("K") != key:
        raise BuildError("palette.json: shared.K должен совпадать с collarKey")
    out = {}
    for cat, entry in pal["cats"].items():
        raw = entry["colors"]
        colors = dict(shared)

        def get(sym, trail=()):
            if sym in trail:
                raise BuildError(f"palette.{cat}: ссылки по кругу: {' → '.join(trail + (sym,))}")
            if sym in shared:
                return shared[sym]
            if sym not in raw:
                raise BuildError(f"palette.{cat}: нет цвета для символа {sym!r}")
            v = raw[sym]
            if v.startswith("@"):
                return get(v[1:], trail + (sym,))
            return parse_hex(v, f"palette.{cat}.{sym}")

        for sym in legend:
            if sym == ".":
                continue
            colors[sym] = get(sym)
            if sym != "K" and colors[sym] == key:
                raise BuildError(f"palette.{cat}.{sym}: совпадает с ключевым цветом ошейника")
        out[cat] = colors
    return out


def read_clip(name, width, height):
    """Кадры клипа из src/base/<name>.txt. Нет файла → пустой список."""
    path = SRC / f"{name}.txt"
    if not path.exists():
        return []
    frames, cur = [], []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.startswith("#"):
            continue
        if not line.strip():
            if cur:
                frames.append(cur)
                cur = []
            continue
        if len(line) != width:
            raise BuildError(f"{path.name}:{n}: {len(line)} символов, нужно {width}")
        cur.append(line)
    if cur:
        frames.append(cur)
    for i, f in enumerate(frames):
        if len(f) != height:
            raise BuildError(f"{path.name}, кадр {i}: {len(f)} строк, нужно {height}")
    return frames


def check_manifest(man, pal):
    errors = []
    rows = {}
    for name, c in man["clips"].items():
        r = c["row"]
        if r in rows:
            errors.append(f"клипы {rows[r]} и {name} занимают одну строку {r}")
        rows[r] = name
        for s in c.get("sounds", []):
            if s["id"] not in man["sounds"]:
                errors.append(f"клип {name}: звук {s['id']!r} не объявлен в sounds")
            if not 0 <= s["frame"] < c["frames"]:
                errors.append(f"клип {name}: звук на кадре {s['frame']}, а кадров {c['frames']}")
        nxt = c.get("next")
        if nxt and nxt != "@state" and nxt not in man["clips"]:
            errors.append(f"клип {name}: next → неизвестный клип {nxt!r}")
    for st, s in man["states"].items():
        for k in ("loop", "play"):
            if k in s and s[k] not in man["clips"]:
                errors.append(f"состояние {st}: {k} → неизвестный клип {s[k]!r}")
        for f in s.get("fidgets", []):
            if f not in man["clips"]:
                errors.append(f"состояние {st}: fidget {f!r} не найден")
    for ev, st in man["events"].items():
        if st not in man["states"]:
            errors.append(f"событие {ev} → неизвестное состояние {st!r}")
    for cat, c in man["cats"].items():
        if cat not in pal["cats"]:
            errors.append(f"кот {cat} есть в manifest, но нет в palette.json")
        sp = c.get("special")
        if sp and sp["row"] in rows:
            errors.append(f"кот {cat}: special на строке {sp['row']}, она уже занята {rows[sp['row']]}")
        for s in (sp or {}).get("sounds", []):
            if s["id"] not in man["sounds"]:
                errors.append(f"кот {cat}: звук {s['id']!r} не объявлен в sounds")
    for cat in pal["cats"]:
        if cat not in man["cats"]:
            errors.append(f"кот {cat} есть в palette.json, но нет в manifest")
    if man["collar"]["keyColor"].upper() != pal["collarKey"].upper():
        errors.append("manifest.collar.keyColor не совпадает с palette.collarKey")
    if errors:
        raise BuildError("manifest.json:\n  - " + "\n  - ".join(errors))


# ---------------------------------------------------------------------------
# Рендер
# ---------------------------------------------------------------------------
def render_frame(grid, colors):
    im = Image.new("RGBA", (len(grid[0]), len(grid)), (0, 0, 0, 0))
    px = im.load()
    for y, row in enumerate(grid):
        for x, ch in enumerate(row):
            if ch == ".":
                continue
            if ch not in colors:
                raise BuildError(f"символ {ch!r} в ({x},{y}) не описан в palette.json")
            px[x, y] = colors[ch]
    return im


def strip(frames, colors):
    w, h = len(frames[0][0]), len(frames[0])
    im = Image.new("RGBA", (w * len(frames), h), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        im.paste(render_frame(f, colors), (i * w, 0))
    return im


def data_uri(im):
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


# ---------------------------------------------------------------------------
# Сборка
# ---------------------------------------------------------------------------
def build():
    pal = load_json(ROOT / "palette.json")
    man = load_json(ROOT / "manifest.json")
    colors = resolve_palette(pal)
    check_manifest(man, pal)

    fw, fh = man["frameSize"]
    progress = []
    clips = {}
    for name, c in sorted(man["clips"].items(), key=lambda kv: kv[1]["row"]):
        w, h = c.get("frameSize", [fw, fh])
        frames = read_clip(name, w, h)
        clips[name] = frames
        progress.append({"clip": name, **c, "drawn": len(frames)})

    sit = clips.get("sit")
    if not sit:
        raise BuildError("нет src/base/sit.txt — базовая поза нужна для превью")

    cats = []
    for cid, entry in pal["cats"].items():
        m = man["cats"][cid]
        cats.append({
            "id": cid, "name": entry["name"], "agent": entry["agent"],
            "role": ROLES.get(entry["agent"], entry["agent"]), "coat": entry["coat"],
            "special": m.get("special", {}).get("about", ""),
            "sit": data_uri(strip(sit, colors[cid])),
            "swatches": {s: "#%02X%02X%02X" % colors[cid][s][:3]
                         for s in pal["legend"] if s not in ".oP*Kg"},
        })

    data = {
        "cats": cats, "legend": pal["legend"], "manifest": man, "progress": progress,
        "pairs": COLLAR_PAIRS, "key": man["collar"]["keyColor"],
    }
    PREVIEW.mkdir(parents=True, exist_ok=True)
    out = PREVIEW / "contract.html"
    out.write_text(CONTRACT_HTML.replace("__DATA__", json.dumps(data, ensure_ascii=False)),
                   encoding="utf-8")

    total = sum(p["frames"] for p in progress)
    drawn = sum(min(p["drawn"], p["frames"]) for p in progress)
    print(f"OK: palette.json и manifest.json без ошибок, котов: {len(cats)}")
    print(f"Нарисовано кадров базового кота: {drawn} из {total}")
    for p in progress:
        mark = "✓" if p["drawn"] >= p["frames"] else ("…" if p["drawn"] else "·")
        print(f"  {mark} {p['clip']:9s} {p['drawn']}/{p['frames']}")
    print(f"Превью: {out.relative_to(ROOT.parent.parent)}")


CONTRACT_HTML = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HomeCrew contract</title>
<style>
:root {
  --bg: #f4f2ee; --panel: #ffffff; --ink: #231c22; --muted: #6d6570;
  --line: #e2ddd6; --accent: #b8541a; --chip: #efebe5;
  --stage-light: #f6f4f0; --card-dark: #2d2b36;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #17151b; --panel: #211f27; --ink: #eeeaf0; --muted: #a39cab;
    --line: #34313c; --accent: #f0973a; --chip: #2c2934;
  }
}
:root[data-theme="dark"] {
  --bg: #17151b; --panel: #211f27; --ink: #eeeaf0; --muted: #a39cab;
  --line: #34313c; --accent: #f0973a; --chip: #2c2934;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1120px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 24px; margin: 0 0 4px; }
.lead { color: var(--muted); margin: 0 0 16px; max-width: 75ch; }
canvas.spr { image-rendering: pixelated; display: block; }
.controls { position: sticky; top: 0; z-index: 5; background: var(--bg); padding: 10px 0;
  display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: center; border-bottom: 1px solid var(--line); }
.ctl { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ctl > span { color: var(--muted); font-size: 13px; }
.seg { display: inline-flex; flex-wrap: wrap; background: var(--chip); border-radius: 10px; padding: 3px; gap: 2px; }
.seg button { border: 0; background: transparent; color: var(--ink); font: inherit; font-size: 13px;
  padding: 5px 10px; border-radius: 7px; cursor: pointer; }
.seg button[aria-pressed="true"] { background: var(--panel); box-shadow: 0 1px 2px rgba(0,0,0,.15); font-weight: 600; }
.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 4px; }
.h { margin: 28px 0 10px; font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.team { display: flex; flex-wrap: wrap; gap: 6px; padding: 12px; border-radius: 14px; overflow-x: auto; }
.team.light { background: var(--stage-light); border: 1px solid #e2ddd6; }
.team.dark { background: var(--card-dark); border: 1px solid #3a3744; margin-top: 8px; }
.team figure { margin: 0; text-align: center; font-size: 12px; }
.team.light figure { color: #6d6570; } .team.dark figure { color: #a39cab; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 12px; }
.agent { display: flex; gap: 12px; align-items: center; padding: 10px 14px; border-radius: 14px; border: 1px solid; }
.agent.light { background: #fff; color: #231c22; border-color: #e2ddd6; }
.agent.dark { background: var(--card-dark); color: #eeeaf0; border-color: #3a3744; }
.agent .who { font-weight: 700; }
.agent .role, .agent .coat { font-size: 12.5px; opacity: .7; }
.agent .eng { display: inline-flex; align-items: center; font-size: 12px; padding: 1px 8px;
  border-radius: 99px; margin-top: 4px; background: rgba(127,127,127,.15); }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 4px 0; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
th, td { text-align: left; padding: 7px 12px; border-bottom: 1px solid var(--line); white-space: nowrap; vertical-align: middle; }
th { color: var(--muted); font-weight: 600; font-size: 12.5px; }
tr:last-child td { border-bottom: 0; }
td.wrap { white-space: normal; min-width: 220px; }
.sw { display: inline-block; width: 18px; height: 18px; border-radius: 4px; border: 1px solid rgba(0,0,0,.15); vertical-align: middle; }
.hex { font: 11px ui-monospace, Menlo, Consolas, monospace; color: var(--muted); display: block; }
.bar { display: inline-block; width: 60px; height: 6px; border-radius: 3px; background: var(--chip); vertical-align: middle; margin-right: 6px; overflow: hidden; }
.bar i { display: block; height: 100%; background: #3f9a4a; }
code { background: var(--chip); padding: 1px 5px; border-radius: 5px; font-size: 12.5px; }
.note { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--accent);
  border-radius: 12px; padding: 12px 16px; margin: 12px 0; }
.note p { margin: 0 0 6px; } .note p:last-child { margin: 0; }
.muted { color: var(--muted); }
</style>
</head>
<body>
<main>
  <h1>HomeCrew · шаг 2 · контракт</h1>
  <p class="lead">Вся команда на базовом коте C в своих окрасах. Пока меняется только палитра:
  телосложение (плотный Felix, стройные Barsik и Sweden, пушистый Bob), пятна Stuart и аксессуары
  появятся на шагах 5–6. Ниже — палитры и черновик <code>manifest.json</code> для согласования.</p>

  <div class="controls">
    <div class="ctl"><span>Цвета ошейника</span><div class="seg" id="pair"></div></div>
    <div class="ctl"><span>Движок</span><div class="seg" id="eng"></div></div>
    <div class="ctl"><span>Тёмная карточка</span><div class="seg" id="dark"></div></div>
    <div class="ctl"><span>Моргание</span><div class="seg" id="blink"></div></div>
  </div>

  <div class="h">Команда (×4)</div>
  <div class="team light" id="team-light"></div>
  <div class="team dark" id="team-dark"></div>

  <div class="h">Карточки агентов (×3)</div>
  <div class="cards" id="cards"></div>

  <div class="h">palette.json — цвета котов</div>
  <div class="panel"><table id="pal"></table></div>

  <div class="h">manifest.json — клипы (строки sheet)</div>
  <div class="panel"><table id="clips"></table></div>

  <div class="h">Состояния и события агента</div>
  <div class="panel"><table id="states"></table></div>

  <div class="note">
    <p><b>anchor [16, 30]</b> — точка на полу под центром кота: x = 16 (середина кадра), y = 30 (строка, на которой стоят лапы). У каждого клипа она одна и та же, поэтому кот не прыгает при смене анимации. У широких кадров 64×32 anchor [32, 30]: кот в центре, место под предмет по бокам.</p>
    <p><b>Ошейник</b> нарисован ключевым цветом <code>#FF00FF</code>. Приложение меняет его на цвет движка. В клипе <code>switch</code> поле <code>collarSwapFrame</code> говорит, с какого кадра ошейник уже нового цвета.</p>
    <p><b>Звуки</b> привязаны к кадрам. <code>once</code> — только при входе в состояние, <code>quiet</code> — тихий, <code>optional</code> — можно выключить в настройках. <code>next: "@state"</code> — вернуться к анимации текущего состояния.</p>
  </div>
</main>

<script>
const DATA = __DATA__;
const state = { pair: 0, eng: "claude", dark: "normal", blink: true };
const images = {}, cache = new Map();
const rgb = h => [0, 2, 4].map(i => parseInt(h.replace("#", "").slice(i, i + 2), 16));
const engColor = () => state.eng === "key" ? DATA.key : DATA.pairs[state.pair][state.eng === "claude" ? 1 : 2];

function seg(id, opts, key) {
  const el = document.getElementById(id);
  for (const [value, label, color] of opts) {
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = (color ? color.map(c => `<span class="dot" style="background:${c}"></span>`).join("") : "") + label;
    b.dataset.value = JSON.stringify(value);
    b.onclick = () => { state[key] = value; sync(); };
    el.appendChild(b);
  }
}

function sync() {
  for (const [id, key] of [["pair", "pair"], ["eng", "eng"], ["dark", "dark"], ["blink", "blink"]])
    for (const b of document.getElementById(id).children)
      b.setAttribute("aria-pressed", String(b.dataset.value === JSON.stringify(state[key])));
  const name = state.eng === "key" ? "ключ" : state.eng === "claude" ? "Claude" : "Codex";
  for (const el of document.querySelectorAll(".eng"))
    el.innerHTML = `<span class="dot" style="background:${engColor()}"></span>${name}`;
  const bg = state.dark === "lighter" ? "#3b3947" : "#2d2b36";
  document.documentElement.style.setProperty("--card-dark", bg);
}

function sheet(cid) {
  const col = engColor(), k = cid + col;
  if (cache.has(k)) return cache.get(k);
  const img = images[cid];
  if (!img || !img.complete || !img.naturalWidth) return null;
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  const x = c.getContext("2d");
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, c.width, c.height), [kr, kg, kb] = rgb(DATA.key), [r, g, b] = rgb(col);
  for (let i = 0; i < d.data.length; i += 4)
    if (d.data[i] === kr && d.data[i + 1] === kg && d.data[i + 2] === kb) { d.data[i] = r; d.data[i + 1] = g; d.data[i + 2] = b; }
  x.putImageData(d, 0, 0);
  cache.set(k, c);
  return c;
}

function cv(cid, s, phase, dark) {
  const c = document.createElement("canvas");
  c.className = "spr"; c.width = c.height = 32 * s;
  Object.assign(c.dataset, { c: cid, s, p: phase, d: dark ? "1" : "" });
  return c;
}

const sil = document.createElement("canvas");
function draw(t) {
  for (const c of document.querySelectorAll("canvas.spr")) {
    const s = +c.dataset.s, src = sheet(c.dataset.c), x = c.getContext("2d");
    x.imageSmoothingEnabled = false;
    x.clearRect(0, 0, c.width, c.height);
    if (!src) continue;
    const p = (t + +c.dataset.p) % 4200, f = state.blink && p < 150 ? 1 : 0;
    if (c.dataset.d && state.dark === "rim") {
      sil.width = c.width; sil.height = c.height;
      const sx = sil.getContext("2d");
      sx.imageSmoothingEnabled = false;
      sx.drawImage(src, f * 32, 0, 32, 32, 0, 0, 32 * s, 32 * s);
      sx.globalCompositeOperation = "source-in";
      sx.fillStyle = "rgba(255,255,255,.55)";
      sx.fillRect(0, 0, sil.width, sil.height);
      sx.globalCompositeOperation = "source-over";
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) x.drawImage(sil, dx, dy);
    }
    x.drawImage(src, f * 32, 0, 32, 32, 0, 0, 32 * s, 32 * s);
  }
  requestAnimationFrame(draw);
}

function build() {
  seg("pair", DATA.pairs.map((p, i) => [i, p[0], [p[1], p[2]]]), "pair");
  seg("eng", [["claude", "Claude"], ["codex", "Codex"], ["key", "ключ"]], "eng");
  seg("dark", [["normal", "как есть"], ["lighter", "светлее"], ["rim", "подсветка контура"]], "dark");
  seg("blink", [[true, "вкл"], [false, "выкл"]], "blink");

  const tl = document.getElementById("team-light"), td = document.getElementById("team-dark");
  const cards = document.getElementById("cards");
  DATA.cats.forEach((cat, i) => {
    const img = new Image(); img.src = cat.sit; images[cat.id] = img;
    for (const [box, dark] of [[tl, false], [td, true]]) {
      const f = document.createElement("figure");
      f.appendChild(cv(cat.id, 4, i * 577 + (dark ? 300 : 0), dark));
      f.insertAdjacentHTML("beforeend", `<figcaption>${cat.name}</figcaption>`);
      box.appendChild(f);
    }
    for (const dark of [false, true]) {
      const el = document.createElement("div");
      el.className = "agent " + (dark ? "dark" : "light");
      el.appendChild(cv(cat.id, 3, i * 911 + (dark ? 450 : 0), dark));
      el.insertAdjacentHTML("beforeend", `<div><div class="who">${cat.name}</div>
        <div class="role">${cat.role}</div><div class="coat">${cat.coat}</div><div class="eng"></div></div>`);
      cards.appendChild(el);
    }
  });

  const slots = Object.keys(DATA.cats[0].swatches);
  const pal = document.getElementById("pal");
  pal.innerHTML = `<tr><th>Кот</th>${slots.map(s => `<th title="${DATA.legend[s]}">${s}</th>`).join("")}</tr>` +
    DATA.cats.map(c => `<tr><td><b>${c.name}</b></td>${slots.map(s =>
      `<td><span class="sw" style="background:${c.swatches[s]}"></span><span class="hex">${c.swatches[s]}</span></td>`).join("")}</tr>`).join("") +
    `<tr><td class="muted">символ</td>${slots.map(s => `<td class="wrap muted" style="min-width:0;font-size:11.5px">${DATA.legend[s]}</td>`).join("")}</tr>`;

  const M = DATA.manifest;
  const snd = c => (c.sounds || []).map(s => `${s.id}@${s.frame}${s.once ? " once" : ""}${s.quiet ? " quiet" : ""}${s.optional ? " opt" : ""}`).join(", ");
  const rows = DATA.progress.map(p => `<tr><td>${p.row}</td><td><b>${p.clip}</b></td><td>${p.frames}</td><td>${p.fps}</td>
    <td>${p.loop ? "loop" : "→ " + (p.next || "")}</td><td>${(p.frameSize || M.frameSize).join("×")}</td><td>${snd(p)}</td>
    <td><span class="bar"><i style="width:${Math.min(100, 100 * p.drawn / p.frames)}%"></i></span>${p.drawn}/${p.frames}</td></tr>`);
  for (const c of DATA.cats) {
    const sp = M.cats[c.id].special;
    rows.push(`<tr><td>${sp.row}</td><td><b>special</b> · ${c.name}</td><td>${sp.frames}</td><td>${sp.fps}</td>
      <td>→ ${sp.next}</td><td>${(sp.frameSize || M.frameSize).join("×")}</td><td>${snd(sp)}</td><td class="wrap muted">${sp.about}</td></tr>`);
  }
  document.getElementById("clips").innerHTML =
    `<tr><th>row</th><th>клип</th><th>кадров</th><th>fps</th><th>дальше</th><th>кадр</th><th>звуки</th><th>нарисовано</th></tr>` + rows.join("");

  const byState = {};
  for (const [ev, st] of Object.entries(M.events)) (byState[st] ||= []).push(ev);
  document.getElementById("states").innerHTML = `<tr><th>состояние</th><th>что играет</th><th>события AgentEvent</th></tr>` +
    Object.entries(M.states).map(([st, s]) => {
      let what = s.loop ? `цикл <b>${s.loop}</b>` : `один раз <b>${s.play}</b> → idle`;
      if (s.fidgets) what += `, иногда ${s.fidgets.join(" / ")} (раз в ${s.fidgetEverySec.join("–")} с)`;
      if (s.longIdle) what += `, через ${s.longIdle.afterSec} с → ${s.longIdle.play}`;
      return `<tr><td><b>${st}</b></td><td class="wrap">${what}</td><td class="wrap">${(byState[st] || []).join(", ") || "—"}</td></tr>`;
    }).join("");

  sync();
  requestAnimationFrame(draw);
}
build();
</script>
</body>
</html>
"""

if __name__ == "__main__":
    try:
        build()
    except BuildError as e:
        print("ОШИБКА:", e, file=sys.stderr)
        sys.exit(1)
