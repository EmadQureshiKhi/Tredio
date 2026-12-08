"""The README's pictures, drawn with Pillow in Tredio's own colours and fonts.

    python3 assets/readme/make_readme_art.py            write every image into assets/readme/
    python3 assets/readme/make_readme_art.py --check    report what would change, write nothing

Needs Pillow with WOFF2 support (`pip install pillow brotli`). It writes:

- hero-dark.png, hero-light.png: the opening card, the eye-in-the-clouds painting fading into ink, with the wordmark
  (TRE lavender, DIO beige, as on tredio.bid) and the tagline. Transparent outside a rounded card; the two differ only
  in the card's outline, one per colour scheme.
- attention-market.png: how attention becomes a market, from the sources to the six signers, the 4-of-6 report on
  Solana, the three markets and their settlement.
- trust.png: who runs what, what the program enforces whoever runs it, and what anyone can check without a key.
- product-map.png: what a person or an agent can do with one trend's index.
- repository.png: what lives where in the repository.
- tree.png: the annotated file tree, with the part to read first banded.

Why it is built this way:

- The colours are the website's: ink, lavender, beige and cloud are read from landing-page/src/app/home.css, never typed
  in here, so a brand change moves the figures with it. Sky blue is the hero painting's own sky and is not a CSS token,
  so it is defined once below. This replaces the generic white palette of the readme-diagrams method with the brand's
  paper (cloud) ground, on purpose: the figures should look like Tredio, not like a diagramming tool.
- The fonts are the website's too (Hanken Grotesk, Newsreader, JetBrains Mono), carried in assets/readme/fonts under the
  SIL Open Font License, because they are not system fonts. They are Latin subsets, so every string drawn is checked
  against the characters they hold: a missing glyph would print as an empty box.
- Text in an accent is derived (`readable_accent`) to clear 4.5:1 on every surface it can land on; the raw accents are
  decorative. `audit()` runs first and nothing is written if any text colour misses AA on any surface. The hero's text
  sits over a painting, so its contrast is measured on the rendered pixels behind each line, against the brightest one.
- Translucent washes are blended to opaque colours first, because ImageDraw overwrites alpha rather than compositing.
- Everything is drawn at 2x and reduced with LANCZOS, at a 960 px figure width (a README column), with even canvas
  heights so the reduction scales both axes alike.
- One `flow()` pass gives every line's position; measuring and drawing both use it, so a panel can never be measured
  shorter than it draws. Gutters widen to fit the widest arrow label, arrow labels sit above their line, and every
  connector is named by panel title, never by coordinates.
- Exactly one panel per figure is emphasised, and emphasis is an ink card: the dark box is where the rule lives.
- The tree is drawn with lines, not box-drawing characters, which a reader's font may lack.
- The wordmark is drawn from the website's own SVG path (landing-page/public/assets/svg/tredio-wordmark.svg), flattened
  here and filled even-odd, so it is the exact brand shape rather than a font imitating it.
- A missing font or source file stops the script with exit code 2: a substituted font would invalidate every measurement.
"""

from __future__ import annotations

import colorsys
import hashlib
import io
import re
import string
import sys
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "assets" / "readme"
TOKENS = ROOT / "landing-page" / "src" / "app" / "home.css"
WORDMARK = ROOT / "landing-page" / "public" / "assets" / "svg" / "tredio-wordmark.svg"
PAINTING = ROOT / "landing-page" / "public" / "assets" / "img" / "eye-in-the-clouds.webp"
FONT_DIR = OUT / "fonts"
FONTS = {
    "regular": ("HankenGrotesk-Variable.woff2", "Regular"),
    "medium": ("HankenGrotesk-Variable.woff2", "Medium"),
    "semibold": ("HankenGrotesk-Variable.woff2", "SemiBold"),
    "bold": ("HankenGrotesk-Variable.woff2", "Bold"),
    "serif": ("Newsreader-Variable.woff2", "Regular"),
    "serif-light": ("Newsreader-Variable.woff2", "Light"),
    "mono": ("JetBrainsMono-Variable.woff2", "Regular"),
    "mono-medium": ("JetBrainsMono-Variable.woff2", "Medium"),
}
# The fonts are Latin subsets: anything else would render as an empty box.
GLYPHS = set(string.ascii_letters + string.digits + string.punctuation + " ") | {"·", "×"}

SCALE = 2
FIGURE_WIDTH = 960
SKY = "#2B6BC0"  # the hero painting's sky; not a CSS token on the site


def px(value: float) -> int:
    return int(round(value * SCALE))


# ---------- colour ----------

def parse_hex(colour: str) -> tuple[int, int, int]:
    text = colour.strip().lstrip("#")
    if len(text) != 6:
        raise ValueError(f"expected #RRGGBB, got {colour!r}")
    return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def relative_luminance(colour: str | tuple[int, int, int]) -> float:
    def channel(value: int) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    rgb = parse_hex(colour) if isinstance(colour, str) else colour
    r, g, b = (channel(v) for v in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(foreground: str | tuple[int, int, int], background: str | tuple[int, int, int]) -> float:
    a, b = relative_luminance(foreground), relative_luminance(background)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def blend(top: str, bottom: str, alpha: float) -> str:
    """`top` at `alpha` over `bottom`, as an opaque colour."""
    t, b = parse_hex(top), parse_hex(bottom)
    return "#%02X%02X%02X" % tuple(round(t[i] * alpha + b[i] * (1 - alpha)) for i in range(3))


def readable_accent(accent: str, *surfaces: str) -> str:
    """The colour nearest `accent` that clears AA on every surface given, searching both ways in value."""
    hue, saturation, value = colorsys.rgb_to_hsv(*[c / 255 for c in parse_hex(accent)])

    def at(v: float) -> str:
        return "#%02X%02X%02X" % tuple(round(c * 255) for c in colorsys.hsv_to_rgb(hue, saturation, v))

    def passes(colour: str) -> bool:
        return all(contrast_ratio(colour, s) >= 4.5 for s in surfaces)

    if passes(accent):
        return accent
    for step in range(1, 46):
        for direction in (-1, 1):
            v = value + direction * step * 0.02
            if 0.0 <= v <= 1.0 and passes(at(v)):
                return at(v)
    return accent


def load_tokens() -> dict[str, str]:
    """The website's colour tokens from the `.home` block of home.css."""
    css = TOKENS.read_text()
    block = css[css.index(".home {"):]
    block = block[:block.index("}")]
    out = {}
    for name in ("ink", "lav", "lav-deep", "beige", "cloud"):
        match = re.search(rf"--{re.escape(name)}:\s*(#[0-9a-fA-F]{{6}})", block)
        if not match:
            raise SystemExit(f"ERROR: --{name} is not a #RRGGBB token in {TOKENS}")
        out[name] = match.group(1).upper()
    return out


T = load_tokens()
INK, LAV, LAV_DEEP, BEIGE, CLOUD = T["ink"], T["lav"], T["lav-deep"], T["beige"], T["cloud"]
# The wordmark's own letter colours on the website: TRE in a light lavender, DIO in beige.
HERO_JSX = ROOT / "landing-page" / "src" / "components" / "home" / "Hero.jsx"


def letter_fills() -> list[str]:
    match = re.search(r"LETTER_FILLS\s*=\s*\[([^\]]+)\]", HERO_JSX.read_text())
    if not match:
        raise SystemExit(f"ERROR: no LETTER_FILLS in {HERO_JSX}")
    return [c.upper() for c in re.findall(r"#[0-9a-fA-F]{6}", match.group(1))]


FILLS = letter_fills()
LAV_LIGHT, WORD_BEIGE = FILLS[0], FILLS[-1]


@dataclass(frozen=True)
class Palette:
    name: str
    page: str
    surface: str
    border: str
    border_strong: str
    text: str
    text_secondary: str
    text_muted: str
    accent: str
    accent_text: str
    band: str
    rule: str
    second: str  # a second decorative colour (signature dots, the enclave)


def paper() -> Palette:
    surface = blend("#FFFFFF", CLOUD, 0.62)
    band = blend(SKY, surface, 0.08)
    return Palette(
        name="paper", page=CLOUD, surface=surface, border=blend(BEIGE, surface, 0.85), border_strong=blend(INK, CLOUD, 0.42),
        text=INK, text_secondary=blend(INK, surface, 0.80), text_muted=blend(INK, surface, 0.68),
        accent=SKY, accent_text=readable_accent(SKY, surface, band, CLOUD), band=band, rule=blend(BEIGE, CLOUD, 0.75),
        second=LAV_DEEP,
    )


def ink() -> Palette:
    surface = blend("#FFFFFF", INK, 0.035)
    band = blend(LAV, surface, 0.12)
    return Palette(
        name="ink", page=INK, surface=surface, border=surface, border_strong=blend(CLOUD, INK, 0.4),
        text=CLOUD, text_secondary=blend(CLOUD, surface, 0.78), text_muted=blend(CLOUD, surface, 0.64),
        accent=LAV, accent_text=readable_accent(LAV_LIGHT, surface, band), band=band, rule=blend(CLOUD, INK, 0.15),
        second=LAV,
    )


PAPER, INK_CARD = paper(), ink()


def audit(palette: Palette) -> list[str]:
    problems = []
    for surface_name in ("surface", "band", "page"):
        surface = getattr(palette, surface_name)
        for role in ("text", "text_secondary", "text_muted", "accent_text"):
            colour = getattr(palette, role)
            ratio = contrast_ratio(colour, surface)
            line = f"  {'ok  ' if ratio >= 4.5 else 'FAIL'}  {palette.name:5} {role:15} {colour} on the {surface_name:7} {surface}  {ratio:5.2f}:1"
            print(line)
            if ratio < 4.5:
                problems.append(line.strip())
    return problems


# ---------- type ----------

_fonts: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def font(kind: str, size: float) -> ImageFont.FreeTypeFont:
    key = (kind, px(size))
    if key not in _fonts:
        name, style = FONTS[kind]
        f = ImageFont.truetype(str(FONT_DIR / name), px(size))
        f.set_variation_by_name(style)
        if kind.startswith("serif"):
            f.set_variation_by_axes([{"Regular": 400, "Light": 300}[style], min(72, max(6, size * 1.2))])
        _fonts[key] = f
    return _fonts[key]


def line_height(f: ImageFont.FreeTypeFont) -> int:
    ascent, descent = f.getmetrics()
    return int((ascent + descent) * 1.32)


def check_glyphs(text: str) -> str:
    missing = {c for c in text if c not in GLYPHS}
    if missing:
        raise SystemExit(f"ERROR: {sorted(missing)} in {text!r} are not in the figure fonts' Latin subset")
    return text


def wrap(text: str, f: ImageFont.FreeTypeFont, max_width: int) -> list[str]:
    if not text:
        return []
    check_glyphs(text)
    lines, words = [], text.split()
    current = words[0]
    for word in words[1:]:
        candidate = f"{current} {word}"
        if PROBE.textlength(candidate, font=f) <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word
    lines.append(current)
    return lines


PROBE = ImageDraw.Draw(Image.new("RGB", (8, 8)))


def tracked_width(text: str, f: ImageFont.FreeTypeFont, tracking: float) -> int:
    """Width of `text` with `tracking` (em) added after every character but the last."""
    if not text:
        return 0
    return int(PROBE.textlength(text, font=f) + (len(text) - 1) * tracking * f.size)


def draw_tracked(draw: ImageDraw.ImageDraw, xy: tuple[int, int], text: str, f: ImageFont.FreeTypeFont, fill: str, tracking: float) -> None:
    check_glyphs(text)
    x, y = xy
    for ch in text:
        draw.text((x, y), ch, font=f, fill=fill)
        x += PROBE.textlength(ch, font=f) + tracking * f.size


def draw_text(draw: ImageDraw.ImageDraw, xy: tuple[int, int], text: str, f: ImageFont.FreeTypeFont, fill: str) -> None:
    draw.text(xy, check_glyphs(text), font=f, fill=fill)


# ---------- the wordmark, from the website's SVG ----------

def svg_subpaths(d: str) -> list[list[tuple[float, float]]]:
    """Flatten an SVG path of absolute M, L, H, V, Q, C and Z commands into polygons."""
    tokens = re.findall(r"[MLHVQCZ]|-?(?:\d+\.?\d*|\.\d+)", d)
    paths: list[list[tuple[float, float]]] = []
    current: list[tuple[float, float]] = []
    x = y = 0.0
    i, command = 0, ""

    def number() -> float:
        nonlocal i
        value = float(tokens[i])
        i += 1
        return value

    while i < len(tokens):
        if tokens[i].isalpha():
            command = tokens[i]
            i += 1
            if command == "Z":
                if current:
                    paths.append(current)
                current = []
                continue
        if command == "M":
            if current:
                paths.append(current)
            x, y = number(), number()
            current = [(x, y)]
            command = "L"
        elif command == "L":
            x, y = number(), number()
            current.append((x, y))
        elif command == "H":
            x = number()
            current.append((x, y))
        elif command == "V":
            y = number()
            current.append((x, y))
        elif command == "Q":
            cx, cy, ex, ey = number(), number(), number(), number()
            for k in range(1, 17):
                t = k / 16
                current.append(((1 - t) ** 2 * x + 2 * (1 - t) * t * cx + t * t * ex, (1 - t) ** 2 * y + 2 * (1 - t) * t * cy + t * t * ey))
            x, y = ex, ey
        elif command == "C":
            c1x, c1y, c2x, c2y, ex, ey = (number() for _ in range(6))
            for k in range(1, 25):
                t = k / 24
                a, b, c, e = (1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3
                current.append((a * x + b * c1x + c * c2x + e * ex, a * y + b * c1y + c * c2y + e * ey))
            x, y = ex, ey
        else:
            raise SystemExit(f"ERROR: the wordmark path uses {command!r}, which this flattener does not read")
    if current:
        paths.append(current)
    return paths


def wordmark_svg() -> tuple[float, float, list[list[tuple[float, float]]]]:
    svg = WORDMARK.read_text()
    box = re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg)
    if not box:
        raise SystemExit(f"ERROR: no viewBox in {WORDMARK}")
    polygons = [p for d in re.findall(r'\sd="([^"]+)"', svg) for p in svg_subpaths(d)]
    return float(box.group(1)), float(box.group(2)), polygons


def wordmark_mask(height: int, only_first_letter: bool = False) -> Image.Image:
    """The wordmark (or its T) as an antialiased L mask `height` device pixels tall, filled even-odd."""
    vw, vh, polygons = wordmark_svg()
    if only_first_letter:
        polygons = polygons[:1]
        vw = max(x for x, _ in polygons[0]) + 0.5
    over = 4
    scale = height * over / vh
    size = (int(vw * scale) + 2, height * over)
    mask = Image.new("L", size, 0)
    for polygon in polygons:
        layer = Image.new("L", size, 0)
        ImageDraw.Draw(layer).polygon([(px_ * scale, py * scale) for px_, py in polygon], fill=255)
        mask = ImageChops.difference(mask, layer)
    return mask.resize((size[0] // over, height), Image.LANCZOS)


def split_x(height: int) -> int:
    """Where TRE ends and DIO begins in a wordmark `height` tall: the middle of the gap after E."""
    vw, vh, polygons = wordmark_svg()
    boxes = [(min(x for x, _ in p), min(y for _, y in p), max(x for x, _ in p), max(y for _, y in p)) for p in polygons]
    # A letter's outline is any subpath not inside another's box (the counters of R, D and O are).
    letters = sorted(b for b in boxes if not any(o != b and o[0] <= b[0] and o[1] <= b[1] and o[2] >= b[2] and o[3] >= b[3] for o in boxes))
    if len(letters) != 6:
        raise SystemExit(f"ERROR: expected the six letters of TREDIO in {WORDMARK}, found {len(letters)}")
    e_end, d_start = letters[2][2], letters[3][0]
    return int((e_end + d_start) / 2 * height / vh)


def brand_mark(size: int) -> Image.Image:
    """The site's T in lavender on an ink tile, as the header mark of every figure."""
    tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(tile).rounded_rectangle((0, 0, size - 1, size - 1), radius=int(size * 0.24), fill=INK)
    glyph = wordmark_mask(int(size * 0.56), only_first_letter=True)
    colour = Image.new("RGBA", glyph.size, LAV_LIGHT)
    tile.paste(colour, ((size - glyph.width) // 2, (size - glyph.height) // 2 + int(size * 0.02)), glyph)
    return tile


# ---------- panels ----------

@dataclass
class Item:
    label: str
    note: str = ""
    mono: bool = False
    accent: bool = False


@dataclass
class Art:
    """A drawn element inside a panel, with a fixed height."""
    kind: str
    height: float
    caption: str = ""


@dataclass
class Panel:
    title: str
    eyebrow: str = ""
    subtitle: str = ""
    items: list[Item | Art] = field(default_factory=list)
    emphasis: bool = False
    columns: int = 1  # items laid out in this many columns inside the panel
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0

    @property
    def palette(self) -> Palette:
        return INK_CARD if self.emphasis else PAPER


@dataclass
class Line:
    dx: int
    dy: int
    font: ImageFont.FreeTypeFont
    text: str
    role: str
    bullet: bool = False
    tracking: float = 0.0


@dataclass
class Drawn:
    dx: int
    dy: int
    width: int
    height: int
    art: Art


PANEL_PAD, ITEM_GAP, BULLET, COLUMN_GAP = 15, 10, 13, 22
EYEBROW_TRACK = 0.14


def eyebrow_font() -> ImageFont.FreeTypeFont:
    return font("mono-medium", 7.5)


def flow(panel: Panel, width: int) -> list[Line | Drawn]:
    """Every line and drawing of a panel, relative to its padding. Measuring and drawing both read this."""
    out: list[Line | Drawn] = []
    inner = width - 2 * px(PANEL_PAD)
    y = 0
    if panel.eyebrow:
        f = eyebrow_font()
        out.append(Line(0, y, f, panel.eyebrow.upper(), "eyebrow", tracking=EYEBROW_TRACK))
        y += line_height(f) + px(2)
    f_title = font("semibold", 12.5)
    for line in wrap(panel.title, f_title, inner):
        out.append(Line(0, y, f_title, line, "title"))
        y += line_height(f_title)
    if panel.subtitle:
        f_sub = font("regular", 9)
        for line in wrap(panel.subtitle, f_sub, inner):
            out.append(Line(0, y, f_sub, line, "subtitle"))
            y += line_height(f_sub)
    y += px(9)
    columns = max(1, panel.columns)
    col_width = (inner - (columns - 1) * px(COLUMN_GAP)) // columns
    top = y
    bottoms = []
    indent = px(BULLET)
    for c in range(columns):
        y = top
        mine = [item for k, item in enumerate(panel.items) if k % columns == c]
        dx0 = c * (col_width + px(COLUMN_GAP))
        for k, item in enumerate(mine):
            if k:
                y += px(ITEM_GAP)
            if isinstance(item, Art):
                out.append(Drawn(dx0, y, col_width, px(item.height), item))
                y += px(item.height)
                continue
            f_label = font("mono", 9) if item.mono else font("semibold", 10)
            role = "label-accent" if item.accent else "label"
            for j, line in enumerate(wrap(item.label, f_label, col_width - indent)):
                out.append(Line(dx0 + indent, y, f_label, line, role, bullet=j == 0))
                y += line_height(f_label)
            if item.note:
                f_note = font("regular", 9)
                for line in wrap(item.note, f_note, col_width - indent):
                    out.append(Line(dx0 + indent, y, f_note, line, "note"))
                    y += line_height(f_note)
        bottoms.append(y)
    out.append(Line(0, max(bottoms), font("regular", 1), "", "end"))
    return out


def measure(panel: Panel, width: int) -> int:
    return px(PANEL_PAD) + flow(panel, width)[-1].dy + px(PANEL_PAD) - px(2)


def draw_art(draw: ImageDraw.ImageDraw, image: Image.Image, x: int, y: int, w: int, h: int, art: Art, palette: Palette) -> None:
    if art.kind == "signers":
        # Six signature dots: the enclave (E) and three of the five hosts sign; two hosts wait as standbys.
        f = font("mono-medium", 7.5)
        d = px(17)
        gap = px(5)
        cy = y + h // 2
        labels = [("E", True), ("1", True), ("2", True), ("3", True), ("4", False), ("5", False)]
        cx = x + px(BULLET) - px(1)
        for label, signed in labels:
            box = (cx, cy - d // 2, cx + d, cy + d // 2)
            if signed:
                draw.ellipse(box, fill=palette.second)
                ink_ = INK
            else:
                draw.ellipse(box, outline=palette.text_muted, width=SCALE)
                ink_ = palette.text_muted
            tb = draw.textbbox((0, 0), label, font=f)
            draw.text((cx + d // 2 - (tb[0] + tb[2]) // 2, cy - (tb[1] + tb[3]) // 2), label, font=f, fill=ink_)
            cx += d + gap
        if art.caption:
            f_cap = font("regular", 9)
            tb = draw.textbbox((0, 0), art.caption, font=f_cap)
            draw_text(draw, (cx + px(6), cy - (tb[1] + tb[3]) // 2), art.caption, f_cap, palette.text_secondary)
    elif art.kind == "index":
        # A drawn attention line, clamped: each step moves at most a fifth of the last value. Decorative, no data.
        values = [40, 44, 43, 50, 58, 57, 66, 72, 70, 79, 86, 84, 90]
        left, right = x + px(BULLET), x + w
        top, bottom = y + px(4), y + h - px(4)
        draw.line([(left, bottom), (right, bottom)], fill=palette.rule, width=SCALE // 2 or 1)
        pts = [(left + (right - left) * k / (len(values) - 1), bottom - (bottom - top) * (v - 30) / 65) for k, v in enumerate(values)]
        for k in range(len(pts) - 1):
            # Reports are steps: hold the value, then move at the next report.
            a, b = pts[k], pts[k + 1]
            draw.line([a, (b[0], a[1]), b], fill=palette.accent_text, width=px(1.5), joint="curve")
        end = pts[-1]
        draw.ellipse((end[0] - px(3), end[1] - px(3), end[0] + px(3), end[1] + px(3)), fill=palette.accent_text)
    else:
        raise SystemExit(f"ERROR: unknown art {art.kind!r}")


def draw_panel(image: Image.Image, draw: ImageDraw.ImageDraw, panel: Panel) -> None:
    palette = panel.palette
    box = (panel.x, panel.y, panel.x + panel.width, panel.y + panel.height)
    if panel.emphasis:
        draw.rounded_rectangle(box, radius=px(12), fill=palette.surface)
    else:
        draw.rounded_rectangle(box, radius=px(12), fill=palette.surface, outline=palette.border, width=SCALE)
    ox, oy = panel.x + px(PANEL_PAD), panel.y + px(PANEL_PAD)
    colours = {"eyebrow": palette.accent_text, "title": palette.accent_text if panel.emphasis else palette.text, "subtitle": palette.text_muted,
               "label": palette.text, "label-accent": palette.accent_text, "note": palette.text_secondary}
    for entry in flow(panel, panel.width):
        if isinstance(entry, Drawn):
            draw_art(draw, image, ox + entry.dx, oy + entry.dy, entry.width, entry.height, entry.art, palette)
            continue
        if entry.role == "end":
            continue
        if entry.bullet:
            dot = oy + entry.dy + line_height(entry.font) // 2 - px(2)
            bx = ox + entry.dx - px(BULLET)
            draw.ellipse([bx + px(2), dot, bx + px(6), dot + px(4)], fill=palette.accent)
        if entry.tracking:
            draw_tracked(draw, (ox + entry.dx, oy + entry.dy), entry.text, entry.font, colours[entry.role], entry.tracking)
        else:
            draw_text(draw, (ox + entry.dx, oy + entry.dy), entry.text, entry.font, colours[entry.role])


# ---------- figures: rows of columns of panels, joined by named connectors ----------

@dataclass
class Row:
    columns: list[list[Panel]]
    weights: list[float] | None = None
    min_gutter: float = 18


@dataclass
class Arrow:
    """Left to right between panels in neighbouring columns of one row; the label sits above the line."""
    source: str
    target: str
    label: str = ""


@dataclass
class Fan:
    """From the bottoms of `sources` down to the tops of `targets` in the next row, through one bus line."""
    sources: list[str]
    targets: list[str]
    label: str = ""


ARROW_TRACK = 0.08
PAD = 30


def arrow_font() -> ImageFont.FreeTypeFont:
    return font("mono", 7.5)


class Figure:
    def __init__(self, eyebrow: str, title: str, subtitle: str, rows: list[Row], connectors: list[Arrow | Fan]):
        self.eyebrow, self.title, self.subtitle, self.rows, self.connectors = eyebrow, title, subtitle, rows, connectors

    # The header: the brand mark top left, eyebrow, serif title and subtitle beside it, a rule under them.
    MARK = 34

    def header_left(self) -> int:
        return px(PAD) + px(self.MARK) + px(14)

    def header_lines(self) -> list[Line]:
        width = px(FIGURE_WIDTH) - self.header_left() - px(PAD)
        y = 0
        out = [Line(0, y, eyebrow_font(), self.eyebrow.upper(), "eyebrow", tracking=EYEBROW_TRACK)]
        y += line_height(eyebrow_font()) + px(1)
        f_title = font("serif", 21)
        for line in wrap(self.title, f_title, width):
            out.append(Line(0, y, f_title, line, "title"))
            y += line_height(f_title)
        f_sub = font("regular", 9.5)
        for line in wrap(self.subtitle, f_sub, width):
            out.append(Line(0, y, f_sub, line, "subtitle"))
            y += line_height(f_sub)
        out.append(Line(0, y, f_sub, "", "end"))
        return out

    def header_height(self) -> int:
        return px(PAD) + self.header_lines()[-1].dy + px(24)

    def draw_header(self, image: Image.Image, draw: ImageDraw.ImageDraw, palette: Palette) -> None:
        mark = brand_mark(px(self.MARK))
        image.paste(mark, (px(PAD), px(PAD) + px(2)), mark)
        colours = {"eyebrow": palette.accent_text, "title": palette.text, "subtitle": palette.text_muted}
        for line in self.header_lines():
            if line.role == "end":
                continue
            xy = (self.header_left(), px(PAD) + line.dy - (px(2) if line.role == "eyebrow" else 0))
            if line.tracking:
                draw_tracked(draw, xy, line.text, line.font, colours[line.role], line.tracking)
            else:
                draw_text(draw, xy, line.text, line.font, colours[line.role])
        rule_y = self.header_height() - px(12)
        draw.line([(px(PAD), rule_y), (px(FIGURE_WIDTH) - px(PAD), rule_y)], fill=palette.rule, width=SCALE // 2 or 1)

    def lookup(self) -> dict[str, Panel]:
        return {p.title: p for row in self.rows for column in row.columns for p in column}

    def row_gutter(self, row: Row) -> int:
        titles = {p.title for column in row.columns for p in column}
        needed = px(row.min_gutter)
        for c in self.connectors:
            if isinstance(c, Arrow) and c.source in titles and c.label:
                needed = max(needed, tracked_width(c.label.upper(), arrow_font(), ARROW_TRACK) + px(30))
        return needed

    def gap_after(self, index: int) -> int:
        titles = {p.title for column in self.rows[index].columns for p in column}
        fans = [c for c in self.connectors if isinstance(c, Fan) and set(c.sources) & titles]
        if not fans:
            return px(16)
        labelled = any(f.label for f in fans)
        return px(54) if labelled else px(34)

    def layout(self) -> int:
        y = self.header_height()
        for index, row in enumerate(self.rows):
            gutter = self.row_gutter(row)
            weights = row.weights or [1.0] * len(row.columns)
            usable = px(FIGURE_WIDTH) - 2 * px(PAD) - gutter * (len(row.columns) - 1)
            x = px(PAD)
            bottom = y
            for column, weight in zip(row.columns, weights):
                width = int(usable * weight / sum(weights))
                cy = y
                for panel in column:
                    panel.x, panel.y, panel.width = x, cy, width
                    panel.height = measure(panel, width)
                    cy += panel.height + px(14)
                bottom = max(bottom, cy - px(14))
                x += width + gutter
            # Every column ends on one line: the last panel of a shorter column stretches.
            for column in row.columns:
                last = column[-1]
                last.height = bottom - last.y
            y = bottom + (self.gap_after(index) if index < len(self.rows) - 1 else 0)
        height = y + px(PAD)
        return height + (height % SCALE)

    def arrowhead(self, draw: ImageDraw.ImageDraw, tip: tuple[int, int], direction: str, colour: str) -> None:
        x, y = tip
        if direction == "right":
            draw.polygon([(x - px(7), y - px(4)), (x, y), (x - px(7), y + px(4))], fill=colour)
        else:
            draw.polygon([(x - px(4), y - px(7)), (x, y), (x + px(4), y - px(7))], fill=colour)

    def render(self, palette: Palette = PAPER) -> Image.Image:
        height = self.layout()
        image = Image.new("RGB", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        self.draw_header(image, draw, palette)
        panels = self.lookup()
        stroke = SCALE
        f_arrow = arrow_font()
        for c in self.connectors:
            if isinstance(c, Arrow):
                a, b = panels[c.source], panels[c.target]
                lo, hi = max(a.y, b.y) + px(16), min(a.y + a.height, b.y + b.height) - px(16)
                y = (lo + hi) // 2 if hi > lo else a.y + a.height // 2
                x1, x2 = a.x + a.width, b.x
                draw.line([(x1 + px(4), y), (x2 - px(6), y)], fill=palette.border_strong, width=stroke)
                self.arrowhead(draw, (x2 - px(1), y), "right", palette.border_strong)
                if c.label:
                    label = c.label.upper()
                    w = tracked_width(label, f_arrow, ARROW_TRACK)
                    draw_tracked(draw, ((x1 + x2) // 2 - w // 2, y - line_height(f_arrow) - px(1)), label, f_arrow, palette.text_muted, ARROW_TRACK)
            else:
                sources = [panels[s] for s in c.sources]
                targets = [panels[t] for t in c.targets]
                top = max(s.y + s.height for s in sources)
                bottom = min(t.y for t in targets)
                bus = top + (bottom - top) // 2 if not c.label else top + (bottom - top) * 5 // 8
                xs = [s.x + s.width // 2 for s in sources] + [t.x + t.width // 2 for t in targets]
                for s in sources:
                    sx = s.x + s.width // 2
                    draw.line([(sx, s.y + s.height + px(3)), (sx, bus)], fill=palette.border_strong, width=stroke)
                if len(set(xs)) > 1:
                    draw.line([(min(xs), bus), (max(xs), bus)], fill=palette.border_strong, width=stroke)
                for t in targets:
                    tx = t.x + t.width // 2
                    draw.line([(tx, bus), (tx, t.y - px(6))], fill=palette.border_strong, width=stroke)
                    self.arrowhead(draw, (tx, t.y - px(1)), "down", palette.border_strong)
                if c.label:
                    label = c.label.upper()
                    sx = sources[0].x + sources[0].width // 2
                    ty = (top + bus) // 2 - line_height(f_arrow) // 2
                    draw_tracked(draw, (sx + px(8), ty), label, f_arrow, palette.text_muted, ARROW_TRACK)
        for panel in panels.values():
            draw_panel(image, draw, panel)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


# ---------- the tree ----------

@dataclass
class TreeRow:
    depth: int
    name: str
    note: str
    band: bool = False

    @property
    def is_dir(self) -> bool:
        return self.name.endswith("/")


class TreeFigure(Figure):
    INDENT, STUB, NAME_GAP, ROW_GAP = 16, 8, 22, 6

    def __init__(self, eyebrow: str, title: str, subtitle: str, rows: list[TreeRow]):
        super().__init__(eyebrow, title, subtitle, [], [])
        self.tree = rows
        self.f_name, self.f_note = font("mono", 9), font("regular", 9)

    def name_column(self) -> int:
        return max(px(self.INDENT) * r.depth + px(self.STUB) + px(2) + int(PROBE.textlength(r.name, font=self.f_name)) for r in self.tree) + px(self.NAME_GAP)

    def row_layout(self) -> tuple[list[tuple[int, list[str]]], int]:
        card_inner = px(FIGURE_WIDTH) - 2 * px(PAD) - 2 * px(PANEL_PAD)
        note_width = card_inner - self.name_column()
        y, out = 0, []
        for r in self.tree:
            check_glyphs(r.name)
            lines = wrap(r.note, self.f_note, note_width) or [""]
            out.append((y, lines))
            y += max(line_height(self.f_name), len(lines) * line_height(self.f_note)) + px(self.ROW_GAP)
        return out, y - px(self.ROW_GAP)

    def last_child(self, index: int) -> bool:
        depth = self.tree[index].depth
        for r in self.tree[index + 1:]:
            if r.depth < depth:
                return True
            if r.depth == depth:
                return False
        return True

    def continues(self, index: int, depth: int) -> bool:
        """Whether an ancestor at `depth` still has a child below row `index`."""
        for r in self.tree[index + 1:]:
            if r.depth < depth:
                return False
            if r.depth == depth:
                return True
        return False

    def render(self, palette: Palette = PAPER) -> Image.Image:
        positions, body = self.row_layout()
        top = self.header_height()
        card = (px(PAD), top, px(FIGURE_WIDTH) - px(PAD), top + body + 2 * px(PANEL_PAD))
        height = card[3] + px(PAD)
        height += height % SCALE
        image = Image.new("RGB", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        self.draw_header(image, draw, palette)
        draw.rounded_rectangle(card, radius=px(12), fill=palette.surface, outline=palette.border, width=SCALE)
        ox, oy = card[0] + px(PANEL_PAD), card[1] + px(PANEL_PAD)
        name_col = self.name_column()
        row_h = [max(line_height(self.f_name), len(lines) * line_height(self.f_note)) for _, lines in positions]
        # Bands first, so lines and text land on them; contiguous banded rows share one band.
        i = 0
        while i < len(self.tree):
            if not self.tree[i].band:
                i += 1
                continue
            j = i
            while j + 1 < len(self.tree) and self.tree[j + 1].band:
                j += 1
            y0 = oy + positions[i][0] - px(4)
            y1 = oy + positions[j][0] + row_h[j] + px(3)
            draw.rounded_rectangle((card[0] + px(6), y0, card[2] - px(6), y1), radius=px(6), fill=palette.band)
            i = j + 1
        mid = line_height(self.f_name) // 2
        thin = SCALE // 2 or 1
        for index, (r, (y, lines)) in enumerate(zip(self.tree, positions)):
            row_y = oy + y
            x = ox + px(self.INDENT) * r.depth
            if r.depth > 0:
                elbow_x = x - px(self.INDENT) + px(4)
                draw.line([(elbow_x, row_y - px(self.ROW_GAP) + px(1)), (elbow_x, row_y + mid)], fill=palette.border_strong, width=thin)
                draw.line([(elbow_x, row_y + mid), (elbow_x + px(self.STUB), row_y + mid)], fill=palette.border_strong, width=thin)
                for depth in range(1, r.depth):
                    if self.continues(index, depth):
                        line_x = ox + px(self.INDENT) * (depth - 1) + px(4)
                        draw.line([(line_x, row_y - px(self.ROW_GAP)), (line_x, row_y + row_h[index] + px(self.ROW_GAP))], fill=palette.border_strong, width=thin)
                if not self.last_child(index):
                    draw.line([(elbow_x, row_y + mid), (elbow_x, oy + positions[index + 1][0])], fill=palette.border_strong, width=thin)
            name_x = x + (px(self.STUB) + px(2) if r.depth else 0)
            draw_text(draw, (name_x, row_y), r.name, self.f_name, palette.accent_text if r.is_dir else palette.text)
            for k, line in enumerate(lines):
                draw_text(draw, (ox + name_col, row_y + k * line_height(self.f_note) + px(1)), line, self.f_note, palette.text_secondary)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


# ---------- the hero ----------

HERO_TEXT_MIN = {"large": 3.0, "body": 4.5}


def hero(outline: str) -> tuple[Image.Image, list[str]]:
    """The painting fading into ink, the wordmark, the tagline. Returns the image and any contrast failures."""
    width = px(FIGURE_WIDTH)
    painting = Image.open(PAINTING).convert("RGB")
    scaled_h = round(painting.height * width / painting.width)
    painting = painting.resize((width, scaled_h), Image.LANCZOS)
    shift = px(14)            # a little of the top sky off, so the eye sits higher in the card
    fade_from, fade_to = px(238), px(352)   # under the fingers, through the lower clouds, to solid ink

    f_eyebrow = font("mono-medium", 8)
    f_tag = font("serif-light", 25)
    f_line = font("regular", 10.5)
    eyebrow = "ATTENTION MARKETS ON SOLANA"
    tagline = "Trade the world's attention."
    line = "Attention perps  ·  Up/Down series on an on-chain book  ·  Trend coins"
    mark_h = px(70)
    mark = wordmark_mask(mark_h)
    split = split_x(mark_h)
    eb_w = tracked_width(eyebrow, f_eyebrow, 0.22)
    tag_box = PROBE.textbbox((0, 0), check_glyphs(tagline), font=f_tag)
    line_box = PROBE.textbbox((0, 0), check_glyphs(line), font=f_line)

    # The block under the painting, measured from its own ink.
    y_eyebrow = fade_to - px(6)
    y_mark = y_eyebrow + line_height(f_eyebrow) + px(14)
    y_tag = y_mark + mark_h + px(20)
    y_line = y_tag + (tag_box[3] - tag_box[1]) + px(14)
    height = y_line + (line_box[3] - line_box[1]) + px(34)
    height += height % SCALE

    base = Image.new("RGB", (width, height), INK)
    base.paste(painting.crop((0, shift, width, min(scaled_h, shift + height))), (0, 0))
    # The fade to ink: a smoothstep alpha, composited, so the painting's own pixels are darkened rather than replaced.
    fade = Image.new("L", (1, height), 0)
    for row in range(height):
        t = min(1.0, max(0.0, (row - fade_from) / (fade_to - fade_from)))
        fade.putpixel((0, row), int(255 * t * t * (3 - 2 * t)))
    base = Image.composite(Image.new("RGB", (width, height), INK), base, fade.resize((width, height)))
    # A soft vignette at the top corners keeps the card's edge from glaring on a light page.
    draw = ImageDraw.Draw(base)

    problems: list[str] = []

    def place(text_box: tuple[int, int, int, int], colour: str, kind: str, what: str) -> None:
        region = base.crop(text_box)
        pixels = list(getattr(region, "get_flattened_data", region.getdata)())
        brightest = max(pixels, key=relative_luminance)
        darkest = min(pixels, key=relative_luminance)
        worst = min(contrast_ratio(colour, brightest), contrast_ratio(colour, darkest))
        ok = worst >= HERO_TEXT_MIN[kind]
        print(f"  {'ok  ' if ok else 'FAIL'}  hero  {what:9} {colour} over the painting  worst {worst:5.2f}:1 (needs {HERO_TEXT_MIN[kind]})")
        if not ok:
            problems.append(f"hero {what} {worst:.2f}:1")

    eb_x = (width - eb_w) // 2
    place((eb_x, y_eyebrow, eb_x + eb_w, y_eyebrow + line_height(f_eyebrow)), BEIGE, "body", "eyebrow")
    mark_x = (width - mark.width) // 2
    place((mark_x, y_mark, mark_x + mark.width, y_mark + mark_h), LAV_LIGHT, "large", "wordmark")
    tag_x = (width - (tag_box[2] - tag_box[0])) // 2 - tag_box[0]
    place((tag_x + tag_box[0], y_tag, tag_x + tag_box[2], y_tag + tag_box[3] - tag_box[1]), CLOUD, "large", "tagline")
    line_x = (width - (line_box[2] - line_box[0])) // 2 - line_box[0]
    line_colour = blend(CLOUD, INK, 0.7)
    place((line_x + line_box[0], y_line, line_x + line_box[2], y_line + line_box[3] - line_box[1]), line_colour, "body", "line")

    draw_tracked(draw, (eb_x, y_eyebrow), eyebrow, f_eyebrow, BEIGE, 0.22)
    tre = Image.new("RGB", mark.size, LAV_LIGHT)
    dio = Image.new("RGB", mark.size, WORD_BEIGE)
    left = mark.crop((0, 0, split, mark.height))
    right = mark.crop((split, 0, mark.width, mark.height))
    base.paste(tre.crop((0, 0, split, mark.height)), (mark_x, y_mark), left)
    base.paste(dio.crop((split, 0, mark.width, mark.height)), (mark_x + split, y_mark), right)
    draw.text((tag_x, y_tag - tag_box[1]), tagline, font=f_tag, fill=CLOUD)
    draw.text((line_x, y_line - line_box[1]), line, font=f_line, fill=line_colour)

    # Transparent outside the rounded card; the outline is the only thing that differs between the two schemes.
    inset = px(2)
    card = (inset, inset, width - inset - 1, height - inset - 1)
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle(card, radius=px(22), fill=255)
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.paste(base, (0, 0), mask)
    ImageDraw.Draw(image).rounded_rectangle(card, radius=px(22), outline=outline, width=SCALE)
    return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS), problems


# ---------- content ----------

def attention_market() -> Figure:
    sources = Panel("Readings", eyebrow="01  Sources", subtitle="A day of attention per reading, counted with the terms the trend's listing binds", items=[
        Item("LunarCrush", "distinct creators on X, YouTube, TikTok, Reddit, Instagram and news"),
        Item("Wikipedia", "human views of the trend's article, one whole UTC day"),
        Item("Bluesky", "distinct people, in units of ten, at most a quarter of an index"),
        Item("Hacker News and Nansen", "a boost, and net smart-money flow for crypto trends"),
    ])
    signers = Panel("Six signers", eyebrow="02  Oracle", subtitle="All run by the team on devnet, each on its own machine", items=[
        Item("Five hosts, five regions", "each recounts every reading at its source and recomputes the index before it signs"),
        Item("One attested enclave", "a Confidential Space signer whose key exists only inside it; anyone can check its attestation", accent=True),
        Item("No reading goes back", "a signer refuses terms the listing does not bind and windows older than ones it signed"),
    ])
    report = Panel("A report on Solana", eyebrow="03  The tredio program", subtitle="Recorded only with four of the six signatures", emphasis=True, items=[
        Art("signers", 20, caption="sign each report"),
        Item("submit_report", "the Ed25519 precompile carries the signatures; the program counts distinct members over the exact bytes", mono=True),
        Item("The enclave signs every report", "unless it has signed nothing for ten minutes; then each move stays within 20% of the last index it signed"),
        Item("Each move clamped to 20%", "and the index moves only when a new reading arrives, never with the clock"),
        Art("index", 30),
    ])
    perps = Panel("Attention perps", eyebrow="04  Markets", items=[
        Item("Long or short a trend's index, up to 3x"),
        Item("Fills at the next report", "never at a price already public; funding moves with the skew"),
        Item("Liquidated under 10% maintenance", "by anyone, for a reward"),
    ])
    book = Panel("Up/Down series", eyebrow="04  Markets", items=[
        Item("Will the index close above its open?", "24-hour and 7-day series for every trend"),
        Item("1 USDC per complete set", "every open series holds exactly 1 USDC per set"),
        Item("An on-chain order book", "128 maker seats, 128 orders a side, 0.001 USDC ticks"),
    ])
    coins = Panel("Trend coins", eyebrow="04  Markets", items=[
        Item("A coin per trend, on a bonding curve"),
        Item("A floor that only rises", "with the trend's peak attention"),
        Item("Graduates at 2,000 USDC", "into a constant-product pool inside the program, its liquidity locked"),
    ])
    settle = Panel("Settlement", eyebrow="05  Settled from signed numbers", columns=3, items=[
        Item("Series", "settle on the first signed report after expiry; the winning side redeems 1 USDC a token"),
        Item("Perps", "requests fill and positions are liquidated at signed reports; the keeper, or anyone, cranks and cannot choose the price"),
        Item("No signed report in time", "none within 900 s of expiry: two days later anyone may void the series, and each side pays 0.50 USDC"),
    ])
    return Figure(
        "How it works",
        "How attention becomes a market",
        "Public attention is counted, signed by four of six oracle signers and recorded on Solana; three markets trade that number and settle on it.",
        [
            Row([[sources], [signers], [report]], weights=[1.0, 1.0, 1.12]),
            Row([[perps], [book], [coins]], min_gutter=16),
            Row([[settle]]),
        ],
        [
            Arrow("Readings", "Six signers", "readings"),
            Arrow("Six signers", "A report on Solana", "4 signatures"),
            Fan(["A report on Solana"], ["Attention perps", "Up/Down series", "Trend coins"], "the signed index"),
            Fan(["Attention perps", "Up/Down series", "Trend coins"], ["Settlement"]),
        ],
    )


def trust() -> Figure:
    you = Panel("You", eyebrow="Owns the account", items=[
        Item("A wallet or a passkey", "Solflare first; a passkey's WebAuthn assertion through the secp256r1 precompile"),
        Item("Session keys on your device", "trade without a prompt, within what you granted"),
    ])
    team = Panel("The team, on devnet", eyebrow="Runs the services", items=[
        Item("Six signers and the coordinator", "the coordinator chooses when to report and could hold a reading back a while"),
        Item("The sponsor", "pays fees and rent for allowlisted instructions after simulating them"),
        Item("The keeper", "fills, settles, liquidates and returns rent"),
        Item("Squads multisig, 2 of 3", "the upgrade authority and the admin; the team holds all three member keys on devnet"),
    ])
    program = Panel("What the program enforces", eyebrow="Whoever runs the rest", emphasis=True, items=[
        Item("4 of 6 distinct signers", "over the exact report bytes, the attested enclave among them unless silent for ten minutes"),
        Item("Each move within 20%", "of the last index, per report"),
        Item("A session does only what it was granted", "its actions, until its end, within a daily USDC cap; it never withdraws, grants or revokes"),
        Item("Perps fill at the next report", "the keeper cranks; it cannot choose the price"),
        Item("The sponsor only pays", "it cannot sign for an account or pay for admin, oracle or keeper instructions"),
        Item("Two approvals to change the code", "the deployer alone and a single approval were both refused on devnet"),
    ])
    checks = Panel("What anyone can check", eyebrow="No key needed", items=[
        Item("pnpm audit:index", "every report's signatures from chain data, against the signer set in force; hourly in CI", mono=True),
        Item("pnpm recompute", "every live index from the published readings, equal to what was signed", mono=True),
        Item("pnpm verify:enclave", "Google's attestation: the hardware, the image digest, its key in the signer set", mono=True),
        Item("pnpm verify --chain-only", "build hashes, the signer set, the multisig, and that the vault covers what it owes", mono=True),
        Item("pnpm claims", "every claim in JUDGES.md: its files, tests and devnet transactions exist", mono=True),
        Item("pnpm judge", "every keyless check with timings, tests included, leaving the working tree as it was", mono=True),
    ])
    return Figure(
        "Trust",
        "Who you trust, and for what",
        "The team runs the services on devnet. The program holds the rules whoever runs them, and every claim can be checked from chain data without any of the team's keys.",
        [Row([[you, team], [program], [checks]], weights=[1.0, 1.08, 1.0])],
        [Arrow("You", "What the program enforces", "session trades"), Arrow("The team, on devnet", "What the program enforces", "reports, fees"),
         Arrow("What the program enforces", "What anyone can check", "chain data")],
    )


def product_map() -> Figure:
    trend = Panel("One trend, one signed index from 0 to 100", eyebrow="Everything starts here", columns=3, items=[
        Item("Surfaced by someone", "whoever surfaced it first earns 15% of its perp fees and 10% of its coin fees"),
        Item("Measured and signed", "by four of six signers, recorded only by the tredio program"),
        Item("Beside its price", "a trend matched to a Phoenix market shows its price, funding and open interest"),
    ])
    trade = Panel("Trade", eyebrow="Markets", emphasis=True, items=[
        Item("Attention perps", "long or short, up to 3x"),
        Item("Up/Down series", "24 h and 7 d, on the on-chain book"),
        Item("Trend coins", "a bonding curve that graduates"),
        Item("No SOL needed", "the sponsor pays fees; a session key signs"),
    ])
    automate = Panel("Automate", eyebrow="Rules", items=[
        Item("Autopilot", "trades rules you write, through a session you grant"),
        Item("Copy trading", "follow a trader's perps within your own caps"),
        Item("Backtests", "rules run against a trend's history"),
    ])
    social = Panel("Follow and call", eyebrow="People", items=[
        Item("Calls and posts", "callers rank only with resolved calls and a record"),
        Item("Paid signals", "committed on chain before anyone can read them; buyers pay for early access"),
        Item("Leaderboards", "traders rank only with closed trades on several days"),
    ])
    agents = Panel("Build on it", eyebrow="Agents and links", items=[
        Item("Blinks", "every live trend is a Solana Action a wallet can trade from a link"),
        Item("MCP server", "reads, verifies signatures itself, trades within a policy", mono=False),
        Item("x402", "paid API routes settle a USDC transfer; no SOL needed"),
        Item("Agent skill", "skills/tredio/SKILL.md", mono=False),
    ])
    return Figure(
        "Product",
        "What you can do with a trend",
        "Every listed trend carries one index that four of six signers signed; everything else is built on that number.",
        [Row([[trend]]), Row([[trade], [automate], [social], [agents]], min_gutter=14)],
        [Fan(["One trend, one signed index from 0 to 100"], ["Trade", "Automate", "Follow and call", "Build on it"])],
    )


def repository() -> Figure:
    programs = Panel("programs/ and proofs/", eyebrow="Rust, Anchor 1.2.2, Lean 4", emphasis=True, items=[
        Item("tredio/", "accounts, sessions, registry, series, book, perps, coins", mono=True, accent=True),
        Item("tredio-faucet/", "test USDC, 1,000 a wallet a day (devnet only)", mono=True),
        Item("tests/", "LiteSVM flows, invariant fuzzing, the Lean model's differential tests", mono=True),
        Item("scripts/deploy.sh", "reproducible build, buffer for the multisig, hash check, IDL on chain", mono=True),
        Item("proofs/", "the Lean 4 model: 20 theorems about the money rules, on Lean's standard axioms only", mono=True, accent=True),
    ])
    services = Panel("apps/ and backend/", eyebrow="Bun services, /health and /live", items=[
        Item("oracle/", "the coordinator and the signer servers", mono=True),
        Item("relayer/", "the sponsor and the x402 facilitator", mono=True),
        Item("keeper/", "fills, settlements, liquidations, rent back", mono=True),
        Item("indexer/", "the programs' events into Postgres", mono=True),
        Item("market-maker/, activity/", "the house and the demo traders, labelled on chain", mono=True),
        Item("autopilot/", "rules, copy trading and signals through granted sessions", mono=True),
        Item("backend/", "the API: radar, sign-in, social, signals, Blinks, x402", mono=True),
    ])
    clients = Panel("Clients and libraries", eyebrow="TypeScript", items=[
        Item("frontend/", "the app: wallets, passkeys, session keys", mono=True),
        Item("admin/", "the operator console: oracle, fleet, moderation", mono=True),
        Item("landing-page/", "tredio.bid, with /security and /source", mono=True),
        Item("packages/sdk/", "generated client, PDAs, RPC pool, audit helpers", mono=True),
        Item("packages/mcp/", "MCP server: verify_index and policy-bound trades", mono=True),
        Item("skills/tredio/", "an agent skill for reading and trading safely", mono=True),
    ])
    return Figure(
        "Repository",
        "What lives where",
        "One Solana program holds the money rules; services sign, sponsor, fill and index around it; the app, console, SDK and agent tools read and trade it.",
        [Row([[programs], [services], [clients]])], [],
    )


def tree() -> TreeFigure:
    rows = [
        TreeRow(0, "Tredio/", "attention perps, Up/Down series and trend coins on Solana"),
        TreeRow(1, "programs/", "the on-chain rules; everything else can fail and the money stays right", band=True),
        TreeRow(2, "tredio/src/registry.rs", "threshold-signed reports, the move clamp, cooling and retirement", band=True),
        TreeRow(2, "tredio/src/auth.rs", "Ed25519 and secp256r1 precompile checks over exact bytes, top level only", band=True),
        TreeRow(2, "tredio/src/instructions/", "accounts, series, book, perps, coins, oracle, admin", band=True),
        TreeRow(2, "tests/tests/fuzz.rs", "random trading sequences; vault, supply and book invariants after each step", band=True),
        TreeRow(2, "scripts/deploy.sh", "solana-verify build, the multisig's upgrade, hash check, IDL", band=True),
        TreeRow(1, "proofs/", "the Lean 4 model of the money rules; Axioms.lean prints what each theorem rests on"),
        TreeRow(1, "apps/oracle/", "signer servers recount every reading before they sign"),
        TreeRow(1, "apps/relayer/", "the sponsor: per-instruction allowlist, budgets, x402 settlement"),
        TreeRow(1, "packages/sdk/src/method.ts", "the index method every signer and the enclave import"),
        TreeRow(1, "packages/sdk/src/audit.ts", "re-checks a report's signatures from a transaction, as the program does"),
        TreeRow(1, "scripts/judge.ts", "pnpm judge: every keyless check, with timings"),
        TreeRow(1, "scripts/audit-index.ts", "pnpm audit:index: every report in a window, hourly in CI"),
        TreeRow(1, "deployments/devnet.json", "program ids, accounts, the signer set and the reproducible build hashes"),
    ]
    return TreeFigure("Where to look", "Read the programs first",
                      "The banded subtree is the part a reviewer should read first: the program that holds every rule about money.", rows)


# ---------- main ----------

def encode(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, "PNG", optimize=True)
    return buffer.getvalue()


def main() -> int:
    check = "--check" in sys.argv
    for path in [TOKENS, WORDMARK, PAINTING, HERO_JSX]:
        if not path.is_file():
            print(f"ERROR: {path} is missing.")
            return 2
    for kind, (name, _) in FONTS.items():
        if not (FONT_DIR / name).is_file():
            print(f"ERROR: the {kind} font is missing at {FONT_DIR / name}.")
            return 2
    problems = audit(PAPER) + audit(INK_CARD)
    hero_dark, dark_problems = hero(outline="#2A3036")
    hero_light, light_problems = hero(outline=blend(INK, "#FFFFFF", 0.22))
    problems += dark_problems + light_problems
    if problems:
        print("Contrast fails; nothing written.")
        for p in problems:
            print("  " + p)
        return 1
    images = {
        "hero-dark.png": hero_dark,
        "hero-light.png": hero_light,
        "attention-market.png": attention_market().render(),
        "trust.png": trust().render(),
        "product-map.png": product_map().render(),
        "repository.png": repository().render(),
        "tree.png": tree().render(),
    }
    for name, image in images.items():
        data = encode(image)
        target = OUT / name
        same = target.is_file() and hashlib.sha256(target.read_bytes()).digest() == hashlib.sha256(data).digest()
        print(f"  {'same   ' if same else 'changed'}  {name}  {image.width}x{image.height}  {len(data) // 1024} KB")
        if not check and not same:
            target.write_bytes(data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
