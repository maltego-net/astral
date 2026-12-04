#!/usr/bin/env python3
"""
HomeCrew · шаг 1 · Style guide базового кота.

Что делает скрипт:
  1. Берёт три варианта базового кота (A, B, C). Каждый нарисован текстовой
     пиксельной картой 32×32: один символ = один пиксель, символ = слот палитры.
  2. Раскрашивает каждый вариант тремя тестовыми окрасами (Kevin, Dave, Bob).
     Сама карта не меняется, меняется только таблица «символ → цвет».
  3. Сохраняет PNG sprite sheet'ы: строка = анимация, столбец = кадр.
     Пока одна строка «blink»: кадр 0 — глаза открыты, кадр 1 — моргнул.
  4. Собирает самодостаточную HTML-страницу превью (картинки встроены внутрь,
     открывается двойным кликом, интернет не нужен).

Запуск (из корня репозитория):
    python3 packages/sprites/tools/style_guide.py
Нужен Pillow:  pip install pillow

Результат:
    packages/sprites/preview/style-guide/<вариант>-<окрас>.png   (64×32, 2 кадра)
    packages/sprites/preview/style-guide.html
"""

import base64
import io
import json
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE.parent / "preview" / "style-guide"
OUT_HTML = HERE.parent / "preview" / "style-guide.html"

FRAME = 32  # размер кадра, px

# ---------------------------------------------------------------------------
# Легенда пиксельных карт
# ---------------------------------------------------------------------------
LEGEND = {
    ".": "прозрачный",
    "o": "контур (общий для всех котов, тёмный, не чисто чёрный)",
    "B": "шерсть, основной цвет",
    "D": "шерсть, тень",
    "t": "узор: полоски табби (у однотонных котов = основной цвет)",
    "W": "белая зона 1: морда и грудь (у рыжего — кремовая)",
    "U": "белая зона 2: лапки-«носочки»",
    "i": "внутренняя сторона уха",
    "N": "нос",
    "E": "радужка глаза",
    "P": "зрачок",
    "*": "блик в глазу",
    "K": "ошейник — ключевой цвет, приложение перекрашивает его на лету",
    "g": "жетон на ошейнике",
}

COLLAR_KEY = "#FF00FF"

# Общие цвета: одинаковые у всех котов (единый стиль команды).
COMMON = {
    "o": "#2A1E26",
    "P": "#2A1E26",
    "*": "#FFFFFF",
    "K": COLLAR_KEY,
    "g": "#F4C542",
}

# Тестовые окрасы. Настоящие палитры котов зафиксируем на шаге 2 (palette.json).
PALETTES = {
    "kevin": {  # рыжий табби
        "B": "#F0973A", "D": "#C8691F", "t": "#B8541A",
        "W": "#FFE6C4", "U": "#FFE6C4",
        "i": "#F3A6A0", "N": "#E46F6F", "E": "#8CC63F",
    },
    "dave": {  # «смокинг», чёрно-белый
        "B": "#3B3947", "D": "#2A2833", "t": "#3B3947",
        "W": "#F5F3EE", "U": "#F5F3EE",
        "i": "#D98A9C", "N": "#E58BA0", "E": "#E8C547",
    },
    "bob": {  # серый табби
        "B": "#9AA0AA", "D": "#737A86", "t": "#5E6572",
        "W": "#E3E6EA", "U": "#E3E6EA",
        "i": "#E3A5AE", "N": "#D98C94", "E": "#D9A441",
    },
}

CATS = {  # подписи для мокапа карточки
    "kevin": {"name": "Kevin", "role": "Девелопер", "label": "рыжий табби"},
    "dave": {"name": "Dave", "role": "Юрист", "label": "смокинг"},
    "bob": {"name": "Bob", "role": "Бухгалтер", "label": "серый табби"},
}

# Цвета ошейника по движку — ВРЕМЕННЫЕ, выбираем на шаге 2.
ENGINES = {"claude": "#F2555A", "codex": "#3B82F6"}

# ---------------------------------------------------------------------------
# Вариант A — «Чиби, анфас». Голова ~80% ширины, крупные глаза, симметричный.
# ---------------------------------------------------------------------------
A = [
    "................................",  # 0
    "................................",  # 1
    "......oo................oo......",  # 2
    "......oBo..............oBo......",  # 3
    ".....oBiBo............oBiBo.....",  # 4
    ".....oBiiBo..........oBiiBo.....",  # 5
    ".....oBiiiBooooooooooBiiiBo.....",  # 6
    "....oBBiiBBBtBBttBBtBBBiiBBo....",  # 7
    "....oBBBBBBBtBBttBBtBBBBBBBo....",  # 8
    "...oBBBBBBBBBBBttBBBBBBBBBBBo...",  # 9
    "...oBBBBBBBBBBBBBBBBBBBBBBBBo...",  # 10
    "...otBBBooBBBBBBBBBBBBooBBBto...",  # 11
    "...oBtBo*PoBBBBBBBBBBo*PoBtBo...",  # 12
    "..otBBBoEPoBBBBBBBBBBoEPoBBBto..",  # 13
    "..oBtBBBooBBBBBBBBBBBBooBBBtBo..",  # 14
    "..otBBBBBBBWWWWNNWWWWBBBBBBBto..",  # 15
    "...oBBBBBBWWWoWooWoWWWBBBBBBo...",  # 16
    "...oDBBBBBWWWWoWWoWWWWBBBBBDo...",  # 17
    "....ooDDDDDWWWWWWWWWWDDDDDoo....",  # 18
    ".....oKKKKKKKKKKKKKKKKKKKKo.....",  # 19
    ".....oKKKKKKKKKKKKKKKKKKKKo..oo.",  # 20
    "......oDBBBWWWWggWWWWBBBDo..oBto",  # 21
    "......oBBBBWWWWWWWWWWBBBBo..oBBo",  # 22
    ".....oBtBBBWWWWWWWWWWBBBtBo.otBo",  # 23
    ".....oBBtBoWWWWWWWWWWoBtBBo.oBBo",  # 24
    ".....otBBBoBWWWWWWWWBoBBBto.oBto",  # 25
    ".....oBtBBoBBWWDDWWBBoBBtBo.oBBo",  # 26
    ".....oBBtBoBBBBDDBBBBoBtBBo.otBo",  # 27
    "....oBBBBBoUUUUDDUUUUoBBBBBoBBo.",  # 28
    "....oUUUBBoUUUUDDUUUUoBBUUUoBo..",  # 29
    ".....oooooooooooooooooooooooo...",  # 30  <- линия пола
    "................................",  # 31
]

# ---------------------------------------------------------------------------
# Вариант B — «Чиби, 3/4». Та же крупная голова, тело повёрнуто, хвост вверх.
# ---------------------------------------------------------------------------
B = [
    "................................",  # 0
    "................................",  # 1
    "....oo.............oo...........",  # 2
    "....oBo...........oBo...........",  # 3
    "...oBiBo.........oBiBo..........",  # 4
    "...oBiiBo.......oBiiBo..........",  # 5
    "...oBiiiBoooooooBiiiBo..........",  # 6
    "...oBiiBBtBttBtBBBiiBo..........",  # 7
    "...oBBBBBtBttBtBBBBBBo..........",  # 8
    "..oBBBBBBBBttBBBBBBBBBo.........",  # 9
    "..oBBBBBBBBBBBBBBBBBBBo.........",  # 10
    "..otBooBBBBBBooBBBBBtBo.........",  # 11
    "..oBt*PoBBBBo*PoBBBtBBo....oo...",  # 12
    ".otBBEPoBBBBoEPoBBBBBtBo..otBo..",  # 13
    ".oBtBooBBBBBBooBBBBBtBBo...oBto.",  # 14
    ".otBBBWWWNNWWWBBBBBBBtBo...otBo.",  # 15
    "..oBBWWoWooWoWWBBBBBBBo....oBBo.",  # 16
    "..oDBWWWoWWoWWBBBBBBBDo....otBo.",  # 17
    "...ooDWWWWWWWDDDDDDDoo.....oBto.",  # 18
    "....oKKKKKKKKKKKKKKKDBo....oBBo.",  # 19
    "....oKKKKKKKKKKKKKKKDBBo...otBo.",  # 20
    "....oWWWWggWBBBBtBBBtBBBo..oBBo.",  # 21
    "....oWWWWWWWBBBBtBBBtBBBto.oBto.",  # 22
    "....oWWWWWWWBBoBtBBBtBBBtBoBBBo.",  # 23
    "....oDDDoBBBBoBtBBBtBBBtBBBBBo..",  # 24
    "....oDDDoBBBBoBBBBtBBBtBBBBo....",  # 25
    "....oDDDoBBBBoBtttBBBtBBBBBo....",  # 26
    "....oDDDoBBBBoBBBBBBtBBBBBBo....",  # 27
    "....oUUUoUUUUoBBBBBtBBBBBBBo....",  # 28
    "....oUUUoUUUUoUUUoBBBBBBBBo.....",  # 29
    ".....ooooooooooooooooooooo......",  # 30  <- линия пола
    "................................",  # 31
]

# ---------------------------------------------------------------------------
# Вариант C — «Классика, анфас». Реалистичные пропорции, голова меньше.
# ---------------------------------------------------------------------------
C = [
    "................................",  # 0
    ".........oo..........oo.........",  # 1
    ".........oBo........oBo.........",  # 2
    "........oBiBo......oBiBo........",  # 3
    "........oBiiBo....oBiiBo........",  # 4
    "........oBiiBBooooBBiiBo........",  # 5
    ".......oBBBiBBtBBtBBiBBBo.......",  # 6
    ".......oBBBBBtBttBtBBBBBo.......",  # 7
    ".......oBBBBBBBttBBBBBBBo.......",  # 8
    ".......otB*PoBBBBBB*PoBto.......",  # 9
    ".......oBtEPoBBBBBBEPotBo.......",  # 10
    ".......otBBBBBBBBBBBBBBto.......",  # 11
    ".......oBBBBWWWNNWWWBBBBo.......",  # 12
    "........oBBWWoWooWoWWBBo........",  # 13
    "........oDBWWWoWWoWWWBDo........",  # 14
    ".........ooDWWWWWWWWDoo.........",  # 15
    "..........oKKKKKKKKKKo..........",  # 16
    "..........oKKKKKKKKKKo..........",  # 17
    "..........oBBWWggWWBBo..........",  # 18
    ".........oBBBWWWWWWBBBo.........",  # 19
    ".........oBtBWWWWWWBtBo.........",  # 20
    "........oBBBtWWWWWWtBBBo........",  # 21
    "........oBtBoWWWWWWoBtBo..oo....",  # 22
    "........oBBtoBWWWWBotBBo.oBto...",  # 23
    ".......oBBtBoBBWWBBoBtBBootBo...",  # 24
    ".......oBtBBoBBDDBBoBBtBooBBo...",  # 25
    ".......oBBtBoBBDDBBoBtBBooBto...",  # 26
    "......oBBtBBoBBDDBBoBBtBBBtBo...",  # 27
    "......oBBBBBoUUDDUUoBBBBBBBo....",  # 28
    "......oUUUBBoUUDDUUoBBUUUBo.....",  # 29
    ".......oooooooooooooooooo.......",  # 30  <- линия пола
    "................................",  # 31
]

# Закрытые глаза для кадра моргания. Накладываются поверх открытых:
# (x, y, строки штампа). Символ-пробел в штампе = «не трогать пиксель».
EYE4_SHUT = ["BBBB", "BBBB", "oooo", "BBBB"]
EYE3_SHUT = ["BBB", "BBB", "ooo", "BBB"]
EYE_C_SHUT = ["BBB", "ooo"]

VARIANTS = {
    "A": {
        "grid": A,
        "blink": [(7, 11, EYE4_SHUT), (21, 11, EYE4_SHUT)],
        "title": "A · Чиби, анфас",
        "about": "Голова почти во всю ширину кадра, крупные глаза, кот смотрит прямо на зрителя.",
        "pros": [
            "лучше всех читается в маленькой карточке, эмоции видны сразу",
            "симметричный: проще рисовать кадры и накладывать аксессуары",
            "аксессуары (наушники, очки, капюшон) получаются крупными",
        ],
        "cons": [
            "бег, прыжки и клубок в анфас выглядят статичнее",
            "хвосту мало места: он стоит «палочкой» сбоку",
        ],
    },
    "B": {
        "grid": B,
        "blink": [(5, 11, EYE3_SHUT), (12, 11, EYE4_SHUT)],
        "title": "B · Чиби, 3/4",
        "about": "Та же крупная голова, лицо почти к зрителю, тело развёрнуто вбок, хвост вверх.",
        "pros": [
            "самый живой: видны спина, лапы и весь хвост",
            "удобен для running, error, «добычи» и особых анимаций",
            "для thinking хвост виден целиком и красиво ходит",
            "лицо читается почти так же, как у A",
        ],
        "cons": [
            "несимметричный: каждый кадр рисуется целиком, чуть больше работы",
            "кот смотрит немного вбок (при желании зеркалим целиком)",
        ],
    },
    "C": {
        "grid": C,
        "blink": [(10, 9, EYE_C_SHUT), (19, 9, EYE_C_SHUT)],
        "title": "C · Классика, анфас",
        "about": "Реалистичные пропорции: голова меньше, уши выше, тело длиннее.",
        "pros": [
            "изящный, «взрослый» силуэт",
            "больше места под позы всем телом (потягивание, умывание)",
        ],
        "cons": [
            "лицо мелкое: в карточке глаза и эмоции читаются хуже",
            "очки, гарнитура и калькулятор будут по 2–3 пикселя",
        ],
    },
}


# ---------------------------------------------------------------------------
# Сборка
# ---------------------------------------------------------------------------
def hex_rgba(h):
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 255)


def check_grid(name, grid):
    """Защита от опечаток: 32 строки по 32 символа, только символы из легенды."""
    assert len(grid) == FRAME, f"{name}: {len(grid)} строк вместо {FRAME}"
    for y, row in enumerate(grid):
        assert len(row) == FRAME, f"{name}, строка {y}: {len(row)} символов"
        for x, ch in enumerate(row):
            assert ch in LEGEND, f"{name}, ({x},{y}): неизвестный символ {ch!r}"


def apply_stamps(grid, stamps):
    g = [list(r) for r in grid]
    for x0, y0, rows in stamps:
        for dy, row in enumerate(rows):
            for dx, ch in enumerate(row):
                if ch != " ":
                    g[y0 + dy][x0 + dx] = ch
    return ["".join(r) for r in g]


def render_frame(grid, palette):
    colors = {**COMMON, **palette}
    im = Image.new("RGBA", (FRAME, FRAME), (0, 0, 0, 0))
    for y, row in enumerate(grid):
        for x, ch in enumerate(row):
            if ch != ".":
                im.putpixel((x, y), hex_rgba(colors[ch]))
    return im


def build_sheet(variant, palette):
    """Sprite sheet: 1 строка (blink) × 2 кадра."""
    frames = [variant["grid"], apply_stamps(variant["grid"], variant["blink"])]
    sheet = Image.new("RGBA", (FRAME * len(frames), FRAME), (0, 0, 0, 0))
    for i, grid in enumerate(frames):
        check_grid("frame", grid)
        sheet.paste(render_frame(grid, palette), (i * FRAME, 0))
    return sheet


def png_data_uri(im):
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data = {"engines": ENGINES, "key": COLLAR_KEY, "cats": CATS, "variants": []}
    for vid, v in VARIANTS.items():
        check_grid(vid, v["grid"])
        sheets = {}
        for pid, pal in PALETTES.items():
            sheet = build_sheet(v, pal)
            path = OUT_DIR / f"{vid}-{pid}.png"
            sheet.save(path)
            sheets[pid] = png_data_uri(sheet)
            print("  ", path.relative_to(HERE.parent.parent.parent))
        data["variants"].append({
            "id": vid, "title": v["title"], "about": v["about"],
            "pros": v["pros"], "cons": v["cons"], "sheets": sheets,
        })
    html = HTML_TEMPLATE.replace("__DATA__", json.dumps(data, ensure_ascii=False))
    OUT_HTML.write_text(html, encoding="utf-8")
    print("  ", OUT_HTML.relative_to(HERE.parent.parent.parent))


HTML_TEMPLATE = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HomeCrew style guide</title>
<style>
:root {
  --bg: #f4f2ee; --panel: #ffffff; --ink: #231c22; --muted: #6d6570;
  --line: #e2ddd6; --accent: #b8541a; --chip: #efebe5;
  --stage-light: #f6f4f0; --stage-dark: #24222b;
  --card-light: #ffffff; --card-dark: #2d2b36;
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
h2 { font-size: 18px; margin: 0 0 6px; }
.lead { color: var(--muted); margin: 0 0 20px; max-width: 70ch; }
canvas.spr { image-rendering: pixelated; image-rendering: crisp-edges; display: block; }
.controls { position: sticky; top: 0; z-index: 5; background: var(--bg);
  padding: 10px 0; display: flex; flex-wrap: wrap; gap: 10px 18px; align-items: center;
  border-bottom: 1px solid var(--line); margin-bottom: 20px; }
.ctl { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ctl > span { color: var(--muted); font-size: 13px; }
.seg { display: inline-flex; background: var(--chip); border-radius: 10px; padding: 3px; gap: 2px; }
.seg button { border: 0; background: transparent; color: var(--ink); font: inherit; font-size: 13px;
  padding: 5px 10px; border-radius: 7px; cursor: pointer; }
.seg button[aria-pressed="true"] { background: var(--panel); box-shadow: 0 1px 2px rgba(0,0,0,.15); font-weight: 600; }
.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; vertical-align: 0; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; margin-bottom: 12px; }
.agent { display: flex; gap: 12px; align-items: center; padding: 12px 14px; border-radius: 14px;
  border: 1px solid var(--line); }
.agent.light { background: var(--card-light); color: #231c22; border-color: #e2ddd6; }
.agent.dark { background: var(--card-dark); color: #eeeaf0; border-color: #3a3744; }
.agent .meta { min-width: 0; }
.agent .who { font-weight: 700; }
.agent .role { opacity: .65; font-size: 13px; }
.agent .status { font-size: 13px; margin-top: 2px; }
.agent .eng { display: inline-flex; align-items: center; font-size: 12px; padding: 1px 8px;
  border-radius: 99px; margin-top: 6px; background: rgba(127,127,127,.15); }
.agent .vtag { margin-left: auto; align-self: flex-start; font-size: 12px; font-weight: 700; opacity: .5; }
.section-title { margin: 28px 0 10px; font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.variant { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 16px; margin-bottom: 16px; }
.variant .row { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; }
.stage { border-radius: 12px; padding: 8px; }
.stage.light { background: var(--stage-light); border: 1px solid #e2ddd6; }
.stage.dark { background: var(--stage-dark); border: 1px solid #3a3744; }
.small { display: flex; flex-direction: column; gap: 8px; }
.small .stage { display: flex; gap: 10px; align-items: flex-end; }
.cap { font-size: 12px; color: var(--muted); margin-top: 4px; }
.text { flex: 1 1 260px; min-width: 240px; }
.text p { margin: 0 0 8px; }
.text ul { margin: 0 0 8px; padding-left: 18px; }
.plus li::marker { content: "+  "; color: #3f9a4a; font-weight: 700; }
.minus li::marker { content: "−  "; color: #c9453f; font-weight: 700; }
.reco { background: var(--panel); border: 1px solid var(--line); border-left: 4px solid var(--accent);
  border-radius: 12px; padding: 12px 16px; margin: 8px 0 20px; }
.reco p { margin: 0; }
.legend { font-size: 13px; color: var(--muted); }
code { background: var(--chip); padding: 1px 5px; border-radius: 5px; font-size: 12.5px; }
@media (max-width: 520px) { .agent .vtag { display: none; } }
</style>
</head>
<body>
<main>
  <h1>HomeCrew · style guide базового кота</h1>
  <p class="lead">Шаг 1 из 9. Три варианта одного и того же кота: разные пропорции и ракурс.
  Все нарисованы в кадре 32×32, контур 1 px, общая линия пола. Выбери один — дальше все 7 котов
  и все анимации строим на нём.</p>

  <div class="controls">
    <div class="ctl"><span>Окрас</span><div class="seg" id="pal"></div></div>
    <div class="ctl"><span>Ошейник</span><div class="seg" id="eng"></div></div>
    <div class="ctl"><span>Моргание</span><div class="seg" id="blink"></div></div>
    <div class="ctl"><span>Сетка и anchor</span><div class="seg" id="grid"></div></div>
  </div>

  <div class="reco"><p><b>Моя рекомендация — B.</b> В карточке он читается почти как A, но у него видны
  хвост, лапы и спина, поэтому анимации (thinking, running, error, особые) получатся живее.
  Если важнее всего крупное лицо и эмоции — бери A. Детали (глаза, хвост, полоски) можно
  переносить между вариантами.</p></div>

  <div class="section-title">Так кот выглядит в карточке агента (×3)</div>
  <div class="cards" id="cards-light"></div>
  <div class="cards" id="cards-dark"></div>

  <div class="section-title">Варианты крупно (×4) и в реальном размере (×1, ×2)</div>
  <div id="variants"></div>

  <p class="legend">Ошейник в PNG нарисован ключевым цветом <code>#FF00FF</code>; превью (и потом
  приложение) на лету меняет его на цвет движка. Цвета движков пока временные, выбираем на шаге 2.
  Линия пола — нижний край строки 30, центр — между пикселями 15 и 16.</p>
</main>

<script>
const DATA = __DATA__;
const state = { pal: "kevin", eng: "claude", blink: true, grid: false };
const images = {};
const cache = new Map();

function rgb(h) { h = h.replace("#", ""); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); }

function seg(id, options, key) {
  const el = document.getElementById(id);
  for (const [value, label, color] of options) {
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = (color ? `<span class="dot" style="background:${color}"></span>` : "") + label;
    b.onclick = () => { state[key] = value; sync(); };
    b.dataset.value = String(value);
    el.appendChild(b);
  }
}

function sync() {
  for (const [id, key] of [["pal", "pal"], ["eng", "eng"], ["blink", "blink"], ["grid", "grid"]]) {
    for (const b of document.getElementById(id).children)
      b.setAttribute("aria-pressed", String(b.dataset.value === String(state[key])));
  }
  const cat = DATA.cats[state.pal];
  const engName = state.eng === "key" ? "ключевой цвет" : state.eng === "claude" ? "Claude" : "Codex";
  const engColor = state.eng === "key" ? DATA.key : DATA.engines[state.eng];
  for (const el of document.querySelectorAll(".who")) el.textContent = cat.name;
  for (const el of document.querySelectorAll(".role")) el.textContent = cat.role + " · " + cat.label;
  for (const el of document.querySelectorAll(".eng"))
    el.innerHTML = `<span class="dot" style="background:${engColor}"></span>${engName}`;
}

// Лист кадров с перекрашенным ошейником (кэшируем).
function sheet(vid) {
  const k = vid + "|" + state.pal + "|" + state.eng;
  if (cache.has(k)) return cache.get(k);
  const img = images[vid + "|" + state.pal];
  if (!img || !img.complete) return null;
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0);
  if (state.eng !== "key") {
    const [kr, kg, kb] = rgb(DATA.key), [r, g, b] = rgb(DATA.engines[state.eng]);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    for (let i = 0; i < d.data.length; i += 4) {
      if (d.data[i] === kr && d.data[i + 1] === kg && d.data[i + 2] === kb && d.data[i + 3] === 255) {
        d.data[i] = r; d.data[i + 1] = g; d.data[i + 2] = b;
      }
    }
    ctx.putImageData(d, 0, 0);
  }
  cache.set(k, c);
  return c;
}

function makeCanvas(vid, scale, phase, dark) {
  const c = document.createElement("canvas");
  c.className = "spr";
  c.width = c.height = 32 * scale;
  c.dataset.v = vid; c.dataset.s = scale; c.dataset.p = phase; c.dataset.dark = dark ? "1" : "";
  return c;
}

function frameAt(t, phase) {
  if (!state.blink) return 0;
  const p = (t + phase) % 3800;
  return (p < 150 || (p > 330 && p < 470 && phase % 2 === 0)) ? 1 : 0;
}

function draw(t) {
  for (const c of document.querySelectorAll("canvas.spr")) {
    const s = +c.dataset.s, src = sheet(c.dataset.v);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, c.width, c.height);
    if (!src) continue;
    const f = frameAt(t, +c.dataset.p);
    ctx.drawImage(src, f * 32, 0, 32, 32, 0, 0, 32 * s, 32 * s);
    if (state.grid && s >= 3) {
      ctx.fillStyle = c.dataset.dark ? "rgba(255,255,255,.08)" : "rgba(0,0,0,.07)";
      for (let i = 1; i < 32; i++) { ctx.fillRect(i * s, 0, 1, 32 * s); ctx.fillRect(0, i * s, 32 * s, 1); }
      ctx.fillStyle = "rgba(0,160,255,.8)";
      ctx.fillRect(0, 31 * s, 32 * s, 1);          // линия пола
      ctx.fillRect(16 * s, 0, 1, 32 * s);          // центр
      ctx.fillStyle = "rgba(255,40,80,.95)";
      ctx.fillRect(16 * s - 3, 31 * s - 3, 6, 6);  // anchor
    }
  }
  requestAnimationFrame(draw);
}

function card(v, dark, i) {
  const el = document.createElement("div");
  el.className = "agent " + (dark ? "dark" : "light");
  el.appendChild(makeCanvas(v.id, 3, i * 1300 + (dark ? 600 : 0), dark));
  el.insertAdjacentHTML("beforeend",
    `<div class="meta"><div class="who"></div><div class="role"></div>
     <div class="status">● думает над задачей…</div><div class="eng"></div></div>
     <div class="vtag">${v.id}</div>`);
  return el;
}

function build() {
  seg("pal", Object.entries(DATA.cats).map(([k, c]) => [k, c.name + " · " + c.label]), "pal");
  seg("eng", [["claude", "Claude", DATA.engines.claude], ["codex", "Codex", DATA.engines.codex],
              ["key", "ключ", DATA.key]], "eng");
  seg("blink", [[true, "вкл"], [false, "выкл"]], "blink");
  seg("grid", [[false, "скрыть"], [true, "показать"]], "grid");
  for (const b of document.getElementById("blink").children) b.onclick = () => { state.blink = b.dataset.value === "true"; sync(); };
  for (const b of document.getElementById("grid").children) b.onclick = () => { state.grid = b.dataset.value === "true"; sync(); };

  const light = document.getElementById("cards-light"), dark = document.getElementById("cards-dark");
  const box = document.getElementById("variants");
  DATA.variants.forEach((v, i) => {
    light.appendChild(card(v, false, i));
    dark.appendChild(card(v, true, i));
    const sec = document.createElement("section");
    sec.className = "variant";
    sec.innerHTML = `<h2>${v.title}</h2>
      <div class="row">
        <div><div class="stage light" data-slot="big-l"></div><div class="cap">×4, светлый фон</div></div>
        <div><div class="stage dark" data-slot="big-d"></div><div class="cap">×4, тёмный фон</div></div>
        <div class="small">
          <div><div class="stage light" data-slot="sm-l"></div><div class="cap">×1 и ×2</div></div>
          <div><div class="stage dark" data-slot="sm-d"></div></div>
        </div>
        <div class="text"><p>${v.about}</p>
          <ul class="plus">${v.pros.map(x => `<li>${x}</li>`).join("")}</ul>
          <ul class="minus">${v.cons.map(x => `<li>${x}</li>`).join("")}</ul></div>
      </div>`;
    sec.querySelector('[data-slot="big-l"]').appendChild(makeCanvas(v.id, 4, i * 900, false));
    sec.querySelector('[data-slot="big-d"]').appendChild(makeCanvas(v.id, 4, i * 900 + 400, true));
    for (const [slot, dk] of [["sm-l", false], ["sm-d", true]]) {
      const st = sec.querySelector(`[data-slot="${slot}"]`);
      st.appendChild(makeCanvas(v.id, 1, i * 700, dk));
      st.appendChild(makeCanvas(v.id, 2, i * 700, dk));
    }
    box.appendChild(sec);
    for (const [pid, uri] of Object.entries(v.sheets)) {
      const img = new Image();
      img.src = uri;
      images[v.id + "|" + pid] = img;
    }
  });
  sync();
  requestAnimationFrame(draw);
}
build();
</script>
</body>
</html>
"""

if __name__ == "__main__":
    main()
