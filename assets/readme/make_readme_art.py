"""The README's pictures, drawn with Pillow from Tredio's own design tokens.

    python3 assets/readme/make_readme_art.py            write every image into assets/readme/
    python3 assets/readme/make_readme_art.py --check    report what would change, write nothing

Needs Pillow (`pip install pillow`) and macOS's SF Pro and SF Mono. It writes:

- hero-dark.png, hero-light.png: the opening lockup, transparent outside a rounded card, one per
  colour scheme (the README serves them with <picture>).
- pipeline.png: how a trade flows, from the signed index to the program to the keeper.
- repository.png: what lives where in the repository.
- tree.png: the annotated file tree.

Why it is built this way:

- The accent is read from frontend/app/globals.css (`--primary` of the light theme, the one these
  white figures sit on), never typed in here, so a brand change moves the figures with it.
- Text in the accent is derived (`readable_accent`) to clear 4.5:1 on both the card and the tinted
  band; the raw accent is only decorative. `audit()` runs first and nothing is written if any text
  colour misses AA on any surface it can land on.
- Translucent washes are blended to opaque colours first, because ImageDraw overwrites alpha rather
  than compositing over it.
- Everything is drawn at 2x and reduced with LANCZOS, at a 960 px figure width (a README column),
  with even canvas heights so the reduction scales both axes alike.
- One `flow()` pass gives every line's position; measuring and drawing both use it, so a panel can
  never be measured shorter than it draws. Gutters widen to fit the widest arrow label, and arrow
  labels sit above their line, with arrows named by panel title rather than coordinates.
- The tree is drawn with lines, not box-drawing characters, which a reader's font may lack.
- The hero centres the brand lockup on its ink (alpha bounding box), not on the file's box, because
  the exported lockup carries transparent padding.
- A missing font or source file stops the script with exit code 2: a substituted font would
  invalidate every measurement.
"""

from __future__ import annotations

import colorsys
import hashlib
import io
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "assets" / "readme"
TOKENS = ROOT / "frontend" / "app" / "globals.css"
GLYPH = ROOT / "assets" / "brand" / "export" / "glyph-on-light.png"
LOCKUP = {"dark": ROOT / "assets" / "brand" / "export" / "lockup-on-dark.png", "light": ROOT / "assets" / "brand" / "export" / "lockup-on-light.png"}
FONTS = {
    "regular": ("/System/Library/Fonts/SFNS.ttf", "Regular"),
    "semibold": ("/System/Library/Fonts/SFNS.ttf", "Semibold"),
    "bold": ("/System/Library/Fonts/SFNS.ttf", "Bold"),
    "mono": ("/System/Library/Fonts/SFNSMono.ttf", "Regular"),
}

SCALE = 2
FIGURE_WIDTH = 960


def px(value: float) -> int:
    return int(round(value * SCALE))


# ---------- colour ----------

def parse_hex(colour: str) -> tuple[int, int, int]:
    text = colour.strip().lstrip("#")
    if len(text) != 6:
        raise ValueError(f"expected #RRGGBB, got {colour!r}")
    return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def relative_luminance(colour: str) -> float:
    def channel(value: int) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(v) for v in parse_hex(colour))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(foreground: str, background: str) -> float:
    a, b = relative_luminance(foreground), relative_luminance(background)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def meets_aa(foreground: str, background: str) -> bool:
    return contrast_ratio(foreground, background) >= 4.5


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
        return all(meets_aa(colour, s) for s in surfaces)

    if passes(accent):
        return accent
    for step in range(1, 46):
        for direction in (-1, 1):
            v = value + direction * step * 0.02
            if 0.0 <= v <= 1.0 and passes(at(v)):
                return at(v)
    return accent


def token(block: str, name: str) -> str:
    match = re.search(rf"--{re.escape(name)}:\s*(#[0-9a-fA-F]{{6}})", block)
    if not match:
        raise SystemExit(f"ERROR: --{name} is not a #RRGGBB token in {TOKENS}")
    return match.group(1)


def load_tokens() -> tuple[dict[str, str], dict[str, str]]:
    """The dark (`:root`) and light (`html[data-theme="light"]`) token blocks of the app."""
    css = TOKENS.read_text()
    root = css[css.index(":root {"):]
    root = root[:root.index("}")]
    light_at = css.index('[data-theme="light"]')
    light = css[light_at:css.index("}", light_at)]
    names = ("bg", "surface", "surface-2", "text", "primary")
    return {n: token(root, n) for n in names}, {n: token(light, n) for n in names}


DARK_TOKENS, LIGHT_TOKENS = load_tokens()
ACCENT = LIGHT_TOKENS["primary"]
LIGHT_SURFACE = "#FAFAFB"
LIGHT_BAND = blend(ACCENT, LIGHT_SURFACE, 0.10)


@dataclass(frozen=True)
class Palette:
    name: str
    page: str
    surface: str
    surface_alt: str
    border: str
    border_strong: str
    text: str
    text_secondary: str
    text_muted: str
    accent: str
    accent_text: str
    band: str
    rule: str


LIGHT = Palette(
    name="light", page="#FFFFFF", surface=LIGHT_SURFACE, surface_alt="#F2F2F4", border="#DFDFE4",
    border_strong="#B9B9C2", text="#131316", text_secondary="#43434E", text_muted="#5F5F6B",
    accent=ACCENT, accent_text=readable_accent(ACCENT, LIGHT_SURFACE, LIGHT_BAND), band=LIGHT_BAND, rule="#E4E4E9",
)
DARK_ACCENT = DARK_TOKENS["primary"]
DARK = Palette(
    name="dark", page=DARK_TOKENS["bg"], surface=DARK_TOKENS["surface"], surface_alt=DARK_TOKENS["surface-2"],
    border="#26262B", border_strong="#33333A", text=DARK_TOKENS["text"], text_secondary="#A1A1AA", text_muted="#8A8A94",
    accent=DARK_ACCENT, accent_text=readable_accent(DARK_ACCENT, DARK_TOKENS["surface"], blend(DARK_ACCENT, DARK_TOKENS["surface"], 0.10)),
    band=blend(DARK_ACCENT, DARK_TOKENS["surface"], 0.10), rule="#26262B",
)


def audit(palette: Palette) -> list[str]:
    problems = []
    for surface_name, surface in (("card", palette.surface), ("band", palette.band)):
        for role in ("text", "text_secondary", "text_muted", "accent_text"):
            colour = getattr(palette, role)
            ratio = contrast_ratio(colour, surface)
            line = f"  {'ok  ' if ratio >= 4.5 else 'FAIL'}  {palette.name:5} {role:15} {colour} on the {surface_name} {surface}  {ratio:5.2f}:1"
            print(line)
            if ratio < 4.5:
                problems.append(line.strip())
    return problems


# ---------- type ----------

_fonts: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def font(kind: str, size: float) -> ImageFont.FreeTypeFont:
    key = (kind, px(size))
    if key not in _fonts:
        path, style = FONTS[kind]
        f = ImageFont.truetype(path, px(size))
        f.set_variation_by_name(style)
        _fonts[key] = f
    return _fonts[key]


def line_height(f: ImageFont.FreeTypeFont) -> int:
    ascent, descent = f.getmetrics()
    return int((ascent + descent) * 1.32)


def wrap(text: str, f: ImageFont.FreeTypeFont, max_width: int, draw: ImageDraw.ImageDraw) -> list[str]:
    if not text:
        return []
    lines, words = [], text.split()
    current = words[0]
    for word in words[1:]:
        candidate = f"{current} {word}"
        if draw.textlength(candidate, font=f) <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word
    lines.append(current)
    return lines


PROBE = ImageDraw.Draw(Image.new("RGB", (8, 8)))


# ---------- figures with panels ----------

@dataclass
class Item:
    label: str
    note: str = ""
    mono: bool = False
    accent: bool = False


@dataclass
class Panel:
    title: str
    subtitle: str = ""
    items: list[Item] = field(default_factory=list)
    emphasis: bool = False
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0


class PanelFigure:
    PAD, PANEL_PAD, ITEM_GAP, PANEL_GAP, MIN_GUTTER, BULLET = 30, 15, 10, 14, 26, 13

    def __init__(self, title: str, subtitle: str, columns: list[list[Panel]], arrows: list[tuple[str, str, str]], weights: list[float] | None = None):
        self.title, self.subtitle, self.columns, self.arrows = title, subtitle, columns, arrows
        self.weights = weights or [1.0] * len(columns)
        self.f_arrow = font("regular", 8)

    def gutter(self) -> int:
        needed = px(self.MIN_GUTTER)
        for _, _, label in self.arrows:
            if label:
                needed = max(needed, int(PROBE.textlength(label, font=self.f_arrow)) + px(26))
        return needed

    def header_left(self) -> int:
        return px(self.PAD) + px(30) + px(12)

    def header_height(self) -> int:
        width = px(FIGURE_WIDTH) - self.header_left() - px(self.PAD)
        lines = max(1, len(wrap(self.subtitle, font("regular", 9), width, PROBE)))
        return px(self.PAD) + line_height(font("bold", 18)) + lines * line_height(font("regular", 9)) + px(20)

    def flow(self, panel: Panel, width: int) -> list[tuple[int, int, ImageFont.FreeTypeFont, str, str, bool]]:
        """Every line of a panel as (dx, dy, font, text, role, bullet), from the panel's padding."""
        out: list[tuple[int, int, ImageFont.FreeTypeFont, str, str, bool]] = []
        inner = width - 2 * px(self.PANEL_PAD)
        y = 0
        f_title = font("semibold", 12)
        for line in wrap(panel.title, f_title, inner, PROBE):
            out.append((0, y, f_title, line, "title", False))
            y += line_height(f_title)
        if panel.subtitle:
            f_sub = font("regular", 9)
            for line in wrap(panel.subtitle, f_sub, inner, PROBE):
                out.append((0, y, f_sub, line, "subtitle", False))
                y += line_height(f_sub)
        y += px(9)
        indent = px(self.BULLET)
        for i, item in enumerate(panel.items):
            if i:
                y += px(self.ITEM_GAP)
            f_label = font("mono", 9) if item.mono else font("semibold", 10)
            role = "label-accent" if item.accent else "label"
            for j, line in enumerate(wrap(item.label, f_label, inner - indent, PROBE)):
                out.append((indent, y, f_label, line, role, j == 0))
                y += line_height(f_label)
            if item.note:
                f_note = font("regular", 9)
                for line in wrap(item.note, f_note, inner - indent, PROBE):
                    out.append((indent, y, f_note, line, "note", False))
                    y += line_height(f_note)
        return out

    def measure(self, panel: Panel, width: int) -> int:
        _, last_y, last_font, *_ = self.flow(panel, width)[-1]
        return px(self.PANEL_PAD) + last_y + line_height(last_font) + px(self.PANEL_PAD)

    def layout(self) -> int:
        gutter = self.gutter()
        usable = px(FIGURE_WIDTH) - 2 * px(self.PAD) - gutter * (len(self.columns) - 1)
        total = sum(self.weights)
        x = px(self.PAD)
        tallest = 0
        top = self.header_height()
        for column, weight in zip(self.columns, self.weights):
            width = int(usable * weight / total)
            y = top
            for panel in column:
                panel.x, panel.y, panel.width = x, y, width
                panel.height = self.measure(panel, width)
                y += panel.height + px(self.PANEL_GAP)
            tallest = max(tallest, y - px(self.PANEL_GAP))
            x += width + gutter
        height = tallest + px(self.PAD)
        return height + (height % SCALE)

    def render(self, palette: Palette) -> Image.Image:
        height = self.layout()
        image = Image.new("RGB", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        top = px(self.PAD)
        mark = Image.open(GLYPH).convert("RGBA").resize((px(30), px(30)), Image.LANCZOS)
        image.paste(mark, (px(self.PAD), top), mark)
        draw.text((self.header_left(), top - px(2)), self.title, font=font("bold", 18), fill=palette.text)
        sub_y = top - px(2) + line_height(font("bold", 18))
        width = px(FIGURE_WIDTH) - self.header_left() - px(self.PAD)
        for line in wrap(self.subtitle, font("regular", 9), width, PROBE):
            draw.text((self.header_left(), sub_y), line, font=font("regular", 9), fill=palette.text_muted)
            sub_y += line_height(font("regular", 9))
        rule_y = self.header_height() - px(11)
        draw.line([(px(self.PAD), rule_y), (px(FIGURE_WIDTH) - px(self.PAD), rule_y)], fill=palette.rule, width=SCALE // 2 or 1)
        colours = {"title": palette.text, "subtitle": palette.text_muted, "label": palette.text, "label-accent": palette.accent_text, "note": palette.text_secondary}
        for column in self.columns:
            for panel in column:
                draw.rounded_rectangle((panel.x, panel.y, panel.x + panel.width, panel.y + panel.height), radius=px(12), fill=palette.surface,
                                       outline=palette.accent if panel.emphasis else palette.border, width=SCALE * (2 if panel.emphasis else 1))
                ox, oy = panel.x + px(self.PANEL_PAD), panel.y + px(self.PANEL_PAD)
                for dx, dy, f, text, role, bullet in self.flow(panel, panel.width):
                    fill = palette.accent_text if role == "title" and panel.emphasis else colours[role]
                    if bullet:
                        dot = oy + dy + line_height(f) // 2 - px(2)
                        draw.ellipse([ox + px(2), dot, ox + px(6), dot + px(4)], fill=palette.accent)
                    draw.text((ox + dx, oy + dy), text, font=f, fill=fill)
        lookup = {panel.title: panel for column in self.columns for panel in column}
        for source, target, label in self.arrows:
            a, b = lookup[source], lookup[target]
            # At the middle of where the two panels overlap vertically, so the arrow always lands on its target.
            lo, hi = max(a.y, b.y) + px(16), min(a.y + a.height, b.y + b.height) - px(16)
            y = (lo + hi) // 2 if hi > lo else a.y + a.height // 2
            x1, x2 = a.x + a.width, b.x
            draw.line([(x1 + px(4), y), (x2 - px(7), y)], fill=palette.border_strong, width=SCALE)
            draw.polygon([(x2 - px(7), y - px(4)), (x2 - px(1), y), (x2 - px(7), y + px(4))], fill=palette.border_strong)
            if label:
                w = int(draw.textlength(label, font=self.f_arrow))
                draw.text(((x1 + x2) // 2 - w // 2, y - line_height(self.f_arrow) - px(2)), label, font=self.f_arrow, fill=palette.text_muted)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


# ---------- the tree ----------

@dataclass
class Row:
    depth: int
    name: str
    note: str
    band: bool = False

    @property
    def is_dir(self) -> bool:
        return self.name.endswith("/")


class TreeFigure(PanelFigure):
    INDENT, STUB, NAME_GAP, ROW_GAP = 16, 8, 20, 6

    def __init__(self, title: str, subtitle: str, rows: list[Row]):
        super().__init__(title, subtitle, [], [])
        self.rows = rows
        self.f_name, self.f_note = font("mono", 9), font("regular", 9)

    def name_column(self) -> int:
        return max(px(self.INDENT) * r.depth + int(PROBE.textlength(r.name, font=self.f_name)) for r in self.rows) + px(self.NAME_GAP)

    def row_layout(self) -> tuple[list[tuple[int, list[str]]], int]:
        card_inner = px(FIGURE_WIDTH) - 2 * px(self.PAD) - 2 * px(self.PANEL_PAD)
        note_width = card_inner - self.name_column()
        y, out = 0, []
        for r in self.rows:
            lines = wrap(r.note, self.f_note, note_width, PROBE) or [""]
            out.append((y, lines))
            y += max(line_height(self.f_name), len(lines) * line_height(self.f_note)) + px(self.ROW_GAP)
        return out, y - px(self.ROW_GAP)

    def last_child(self, index: int) -> bool:
        depth = self.rows[index].depth
        for r in self.rows[index + 1:]:
            if r.depth < depth:
                return True
            if r.depth == depth:
                return False
        return True

    def continues(self, index: int, depth: int) -> bool:
        """Whether an ancestor at `depth` still has a child below row `index`."""
        for r in self.rows[index + 1:]:
            if r.depth < depth:
                return False
            if r.depth == depth:
                return True
        return False

    def render(self, palette: Palette) -> Image.Image:
        positions, body = self.row_layout()
        top = self.header_height()
        card = (px(self.PAD), top, px(FIGURE_WIDTH) - px(self.PAD), top + body + 2 * px(self.PANEL_PAD))
        height = card[3] + px(self.PAD)
        height += height % SCALE
        image = Image.new("RGB", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        # The header, as in the panel figures.
        mark = Image.open(GLYPH).convert("RGBA").resize((px(30), px(30)), Image.LANCZOS)
        image.paste(mark, (px(self.PAD), px(self.PAD)), mark)
        draw.text((self.header_left(), px(self.PAD) - px(2)), self.title, font=font("bold", 18), fill=palette.text)
        sub_y = px(self.PAD) - px(2) + line_height(font("bold", 18))
        for line in wrap(self.subtitle, font("regular", 9), px(FIGURE_WIDTH) - self.header_left() - px(self.PAD), PROBE):
            draw.text((self.header_left(), sub_y), line, font=font("regular", 9), fill=palette.text_muted)
            sub_y += line_height(font("regular", 9))
        draw.line([(px(self.PAD), top - px(11)), (px(FIGURE_WIDTH) - px(self.PAD), top - px(11))], fill=palette.rule, width=1)
        draw.rounded_rectangle(card, radius=px(12), fill=palette.surface, outline=palette.border, width=SCALE)
        ox, oy = card[0] + px(self.PANEL_PAD), card[1] + px(self.PANEL_PAD)
        name_col = self.name_column()
        # Bands first, so lines and text land on them; contiguous banded rows share one band.
        i = 0
        while i < len(self.rows):
            if not self.rows[i].band:
                i += 1
                continue
            j = i
            while j + 1 < len(self.rows) and self.rows[j + 1].band:
                j += 1
            y0 = oy + positions[i][0] - px(3)
            y1 = oy + positions[j][0] + max(line_height(self.f_name), len(positions[j][1]) * line_height(self.f_note)) + px(3)
            draw.rounded_rectangle((card[0] + px(6), y0, card[2] - px(6), y1), radius=px(6), fill=palette.band)
            i = j + 1
        mid = line_height(self.f_name) // 2
        for index, (r, (y, lines)) in enumerate(zip(self.rows, positions)):
            row_y = oy + y
            x = ox + px(self.INDENT) * r.depth
            if r.depth > 0:
                elbow_x = x - px(self.INDENT) + px(4)
                # The elbow from the parent's line into this name.
                start = row_y - px(self.ROW_GAP) - (line_height(self.f_name) - mid) + px(2) if index else row_y
                draw.line([(elbow_x, start), (elbow_x, row_y + mid)], fill=palette.border_strong, width=SCALE // 2 or 1)
                draw.line([(elbow_x, row_y + mid), (elbow_x + px(self.STUB), row_y + mid)], fill=palette.border_strong, width=SCALE // 2 or 1)
                # Pass-throughs for ancestors that still have children below.
                for depth in range(1, r.depth):
                    if self.continues(index, depth):
                        px_x = ox + px(self.INDENT) * (depth - 1) + px(4)
                        draw.line([(px_x, row_y - px(self.ROW_GAP)), (px_x, row_y + line_height(self.f_name) + px(self.ROW_GAP))], fill=palette.border_strong, width=SCALE // 2 or 1)
                if not self.last_child(index):
                    next_y = oy + positions[index + 1][0]
                    draw.line([(elbow_x, row_y + mid), (elbow_x, next_y)], fill=palette.border_strong, width=SCALE // 2 or 1)
            draw.text((x + (px(self.STUB) + px(2) if r.depth else 0), row_y), r.name, font=self.f_name, fill=palette.accent_text if r.is_dir else palette.text)
            for k, line in enumerate(lines):
                draw.text((ox + name_col, row_y + k * line_height(self.f_note) + px(1)), line, font=self.f_note, fill=palette.text_secondary)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


# ---------- the hero ----------

def hero(palette: Palette) -> Image.Image:
    width, height = px(FIGURE_WIDTH), px(232)
    inset = px(2)
    card = (inset, inset, width - inset - 1, height - inset - 1)
    gradient = Image.new("RGB", (width, height))
    fill = ImageDraw.Draw(gradient)
    top, bottom = parse_hex(palette.surface), parse_hex(palette.page)
    for row in range(height):
        t = row / max(1, height - 1)
        fill.line([(0, row), (width, row)], fill=tuple(int(top[c] + (bottom[c] - top[c]) * t) for c in range(3)))
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle(card, radius=px(22), fill=255)
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.paste(gradient, (0, 0), mask)
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(card, radius=px(22), outline=palette.border_strong, width=SCALE)

    # The brand lockup (mark and wordmark), placed by its visible ink.
    source = Image.open(LOCKUP[palette.name]).convert("RGBA")
    art = source.getchannel("A").getbbox()
    source = source.crop(art)
    lockup_height = px(62)
    lockup = source.resize((round(source.width * lockup_height / source.height), lockup_height), Image.LANCZOS)
    f_tag = font("regular", 14)
    tagline = "Trade the world's attention, on Solana."
    tag_box = draw.textbbox((0, 0), tagline, font=f_tag)
    tag_gap, rule_gap, rule_h = px(22), px(20), px(3)
    block = lockup.height + tag_gap + (tag_box[3] - tag_box[1]) + rule_gap + rule_h
    y = inset + (height - 2 * inset - block) // 2
    image.paste(lockup, ((width - lockup.width) // 2, y), lockup)
    y += lockup.height + tag_gap
    draw.text(((width - (tag_box[2] - tag_box[0])) // 2 - tag_box[0], y - tag_box[1]), tagline, font=f_tag, fill=palette.text_muted)
    y += (tag_box[3] - tag_box[1]) + rule_gap
    draw.rounded_rectangle(((width - px(46)) // 2, y, (width + px(46)) // 2, y + rule_h), radius=px(2), fill=palette.accent)
    return image.resize((FIGURE_WIDTH, 232), Image.LANCZOS)


# ---------- content ----------

def pipeline() -> PanelFigure:
    signers = Panel("Six oracle signers", "apps/oracle, fed by the radar in backend/", [
        Item("Readings from six sources", "LunarCrush (X, YouTube, TikTok, Reddit, Instagram, news), Bluesky, GDELT, Wikipedia, Hacker News, Nansen"),
        Item("Each signer recomputes", "every index from the readings and reads the chain itself before it signs"),
        Item("The coordinator submits", "once 4 of 6 signed the exact report bytes; one signs inside a hardware enclave"),
    ])
    people = Panel("Trading accounts", "frontend/, packages/mcp", [
        Item("Owned by a wallet or a passkey", "Solflare first; a passkey through the secp256r1 precompile"),
        Item("A session key trades", "only the actions granted, until its end, within a daily USDC cap"),
        Item("The sponsor pays", "fees and rent, after checking every instruction", accent=True),
    ])
    program = Panel("The tredio program", "programs/tredio, one Anchor program on Solana", [
        Item("submit_report", "accepted only with a threshold of distinct signers, checked through the Ed25519 precompile", mono=True),
        Item("Registry", "64 trend slots; each move is clamped, stale trends cool and retire"),
        Item("Up/Down series and the book", "1 USDC per complete set; session orders fill within 0.10 USDC of the index's implied value"),
        Item("Attention perps", "a request fills at the next report, up to 3x, with funding on the skew"),
        Item("Trend coins", "a bonding curve whose floor ratchets with peak attention"),
    ], emphasis=True)
    keeper = Panel("Keeper", "apps/keeper", [
        Item("Fills perp requests", "at the report after the request, and liquidates under-margined positions"),
        Item("Settles and opens series", "24-hour and 7-day, on each trend's newest index"),
    ])
    proof = Panel("Anyone can check", "", [
        Item("pnpm audit:index", "every report's signatures, again, from chain data alone, hourly in CI", mono=True),
        Item("pnpm verify", "the deployed bytes, the signer set and that the vault covers what it owes", mono=True),
    ])
    never = Panel("Never", "", [
        Item("No keys held", "Tredio never holds a wallet key or a passkey"),
        Item("No off-chain matching", "every order rests on and fills against the on-chain book"),
    ])
    return PanelFigure(
        "How a trade works",
        "The index is signed by four of six oracle signers before Solana records it; people trade it through session keys the program caps; the keeper fills and settles at the next report.",
        [[people, signers], [program], [keeper, proof, never]],
        [("Six oracle signers", "The tredio program", "signed report"), ("Trading accounts", "The tredio program", "session trade"),
         ("The tredio program", "Keeper", "events")],
        weights=[1.0, 1.15, 1.0],
    )


def repository() -> PanelFigure:
    programs = Panel("programs/", "Rust, Anchor 1.2.2", [
        Item("tredio/", "accounts, sessions, registry, series, book, perps, coins", mono=True, accent=True),
        Item("tredio-faucet/", "test USDC, 1,000 a wallet a day (devnet only)", mono=True),
        Item("tests/", "LiteSVM flows, invariant fuzzing, the Lean model's differential test", mono=True),
        Item("scripts/deploy.sh", "reproducible build, deploy, hash check, IDL on chain", mono=True),
        Item("proofs/ (Lean 4)", "12 theorems about the money rules, no sorry", accent=True),
    ], emphasis=True)
    services = Panel("apps/ and backend/", "Bun services, each with /health and /live", [
        Item("oracle/", "coordinator and signer servers, 4 of 6", mono=True),
        Item("relayer/", "the sponsor, and the x402 facilitator", mono=True),
        Item("keeper/", "fills, settlements, liquidations, rent back", mono=True),
        Item("indexer/", "follows the programs' events into Postgres", mono=True),
        Item("market-maker/ and activity/", "the house and the demo traders, labelled on chain", mono=True),
        Item("autopilot/", "rules, copy-trading and signals through granted sessions", mono=True),
        Item("backend/", "the API: radar, sign-in, social, signals, x402", mono=True),
    ])
    clients = Panel("Clients and libraries", "TypeScript", [
        Item("frontend/", "the app: wallets, passkeys, session keys", mono=True),
        Item("admin/", "the operator console: oracle, fleet, moderation", mono=True),
        Item("landing-page/", "tredio.bid, with /security and /source", mono=True),
        Item("packages/sdk/", "generated client, PDAs, RPC pool, audit helpers", mono=True),
        Item("packages/mcp/", "MCP server: verify_index and policy-bound trades", mono=True),
        Item("skills/tredio/", "an agent skill for reading and trading safely", mono=True),
    ])
    return PanelFigure(
        "What lives where",
        "One Solana program holds the money rules; services sign, sponsor, fill and index around it; the app, console, SDK and agent tools read and trade it.",
        [[programs], [services], [clients]], [], weights=[1.0, 1.0, 1.0],
    )


def tree() -> TreeFigure:
    rows = [
        Row(0, "Tredio/", "attention perps, Up/Down series and trend coins on Solana"),
        Row(1, "programs/", "the on-chain rules; everything else can fail and the money stays right", band=True),
        Row(2, "tredio/src/registry.rs", "threshold-signed reports, the move clamp, cooling and retirement", band=True),
        Row(2, "tredio/src/auth.rs", "Ed25519 and secp256r1 precompile checks over exact bytes", band=True),
        Row(2, "tredio/src/instructions/", "account, series, book, perps, coins, oracle, admin", band=True),
        Row(2, "tests/tests/fuzz.rs", "random trading sequences; vault, supply and book invariants each step", band=True),
        Row(2, "scripts/deploy.sh", "solana-verify build, deploy, compare hashes, publish the IDL", band=True),
        Row(1, "proofs/", "Lean 4 model of the money rules; Axioms.lean prints what each theorem rests on"),
        Row(1, "apps/oracle/", "signer servers recompute every index before they sign"),
        Row(1, "apps/relayer/", "the sponsor: per-instruction allowlist, budgets, x402 settlement"),
        Row(1, "packages/sdk/src/audit.ts", "re-checks a report's signatures from a transaction, as the program does"),
        Row(1, "scripts/verify.ts", "pnpm verify: programs, signers, solvency, settled series, tests"),
        Row(1, "scripts/audit-index.ts", "pnpm audit:index: every report in a window, run hourly in CI"),
        Row(1, "deployments/devnet.json", "program ids, accounts, signer set and the reproducible build hashes"),
    ]
    return TreeFigure("Where to look", "The banded subtree is the part a reviewer should read first: the program that holds every rule about money.", rows)


# ---------- main ----------

def encode(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, "PNG", optimize=True)
    return buffer.getvalue()


def main() -> int:
    check = "--check" in sys.argv
    for path in [TOKENS, GLYPH, *LOCKUP.values()]:
        if not path.is_file():
            print(f"ERROR: {path} is missing.")
            return 2
    for kind, (path, _) in FONTS.items():
        if not Path(path).is_file():
            print(f"ERROR: the {kind} font is missing at {path}.")
            return 2
    problems = audit(DARK) + audit(LIGHT)
    if problems:
        print("Contrast fails; nothing written.")
        return 1
    images = {
        "hero-dark.png": hero(DARK),
        "hero-light.png": hero(LIGHT),
        "pipeline.png": pipeline().render(LIGHT),
        "repository.png": repository().render(LIGHT),
        "tree.png": tree().render(LIGHT),
    }
    for name, image in images.items():
        data = encode(image)
        target = OUT / name
        same = target.is_file() and hashlib.sha256(target.read_bytes()).digest() == hashlib.sha256(data).digest()
        print(f"  {'same   ' if same else 'changed'}  {name}  {image.width}x{image.height}")
        if not check and not same:
            target.write_bytes(data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
