#!/usr/bin/env python3
"""WCAG 2.x contrast ratio + APCA Lc (0.0.98G-4g).

Usage:
  python tools/contrast_apca.py #ededed #0a0a0a
  python tools/contrast_apca.py --palette

Foreground first, background second. Prints WCAG ratio and APCA Lc.
"""

from __future__ import annotations

import math
import re
import sys

# APCA 0.0.98G-4g (Myndex / SAPC public constants)
_NORM_BG, _NORM_TXT = 0.56, 0.57
_REV_BG, _REV_TXT = 0.65, 0.62
_BLK_THRS, _BLK_CLMP = 0.022, 1.414
_SCALE = 1.14
_LO_OFFSET = 0.027
_DELTA_Y_MIN = 0.0005
_LO_CLIP = 0.1
_SR, _SG, _SB = 0.2126729, 0.7151522, 0.0721750


def parse_hex(value: str) -> tuple[int, int, int]:
    value = value.strip().lstrip("#")
    if len(value) == 3:
        value = "".join(ch * 2 for ch in value)
    if not re.fullmatch(r"[0-9A-Fa-f]{6}", value):
        raise ValueError(f"expected hex like #ededed, got {value!r}")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))


def blend_on(fg: tuple[int, int, int], bg: tuple[int, int, int], alpha: float) -> tuple[int, int, int]:
    return tuple(round(alpha * a + (1 - alpha) * b) for a, b in zip(fg, bg))


def wcag_linear(channel: int) -> float:
    c = channel / 255.0
    if c <= 0.03928:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def wcag_luminance(rgb: tuple[int, int, int]) -> float:
    r, g, b = (wcag_linear(ch) for ch in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def wcag_ratio(fg: tuple[int, int, int], bg: tuple[int, int, int]) -> float:
    a, b = wcag_luminance(fg), wcag_luminance(bg)
    lighter, darker = (a, b) if a > b else (b, a)
    return (lighter + 0.05) / (darker + 0.05)


def apca_y(rgb: tuple[int, int, int]) -> float:
    r, g, b = (ch / 255.0 for ch in rgb)
    return _SR * (r**2.4) + _SG * (g**2.4) + _SB * (b**2.4)


def _soft_black(y: float) -> float:
    if y >= _BLK_THRS:
        return y
    return y + (_BLK_THRS - y) ** _BLK_CLMP


def apca_lc(fg: tuple[int, int, int], bg: tuple[int, int, int]) -> float:
    """Signed Lc: positive = light text on dark (WoB), negative = dark on light (BoW)."""
    txt, bg_y = _soft_black(apca_y(fg)), _soft_black(apca_y(bg))
    if abs(bg_y - txt) < _DELTA_Y_MIN:
        return 0.0
    if bg_y > txt:
        sapc = (bg_y**_NORM_BG - txt**_NORM_TXT) * _SCALE
        if sapc < _LO_CLIP:
            return 0.0
        return -round((sapc - _LO_OFFSET) * 100, 1)
    sapc = (bg_y**_REV_BG - txt**_REV_TXT) * _SCALE
    if sapc > -_LO_CLIP:
        return 0.0
    return round(-(sapc + _LO_OFFSET) * 100, 1)


def wcag_verdict(ratio: float, role: str) -> str:
    if role == "ui":
        return "PASS" if ratio >= 3.0 else "FAIL"
    if role == "large":
        return "PASS" if ratio >= 3.0 else "FAIL"
    return "PASS" if ratio >= 4.5 else "FAIL"


def apca_verdict(lc: float, role: str) -> str:
    mag = abs(lc)
    floor = {"body": 60, "large": 45, "ui": 30, "fluent": 90}[role]
    prefer = {"body": 75, "large": 60, "ui": 45, "fluent": 90}[role]
    if mag < floor:
        return "FAIL"
    if mag < prefer:
        return "WEAK"
    return "PASS"


def fmt_hex(rgb: tuple[int, int, int]) -> str:
    return "#{:02x}{:02x}{:02x}".format(*rgb)


PAIRS = [
    # token, fg, bg, role, where
    ("--ink on --void", "#ededed", "#0a0a0a", "body", "body, H1, primary text"),
    ("--ink-2 on --void", "#d0d0d0", "#0a0a0a", "body", "lead, nav, FAQ, footer, captions"),
    ("--ink-3 on --void", "#c4c4c4", "#0a0a0a", "body", "eyebrows, timestamps, muted"),
    ("--ink-3 on clipper-board", "#c4c4c4", "#080808", "ui", "timeline times 10px mono"),
    ("text-muted", "#c4c4c4", "#0a0a0a", "body", ".text-muted"),
    ("--ink on --panel", "#ededed", "#171717", "body", "cards / auth"),
    ("--ink-2 on --panel", "#d0d0d0", "#171717", "body", "card secondary"),
    ("--ink on --obsidian-card", "#ededed", "#111113", "body", "studio card"),
    ("--void on --ink", "#0a0a0a", "#ededed", "large", "btn-primary, skip-link"),
    ("--void on cta-light", "#0a0a0a", "#e4e4e7", "large", "header «Начать бесплатно»"),
    ("--ok on --void", "#34d399", "#0a0a0a", "ui", "success / selected"),
    ("--ok on --void body", "#34d399", "#0a0a0a", "body", "if used as text"),
    ("iphone check", "#4ade80", "#111214", "ui", "save check icon"),
    ("iphone caption", "#d4d4d8", "#111214", "body", "«Сохранено» 10–13px"),
    ("--accent-hot on --void", "#ff6b54", "#0a0a0a", "ui", "hot accent"),
    ("twitch play", "#bf94ff", "#0c0c0c", "ui", "Twitch timeline"),
    ("youtube play", "#ff667a", "#0c0c0c", "ui", "YouTube timeline"),
    ("unfilled rail", "#777777", "#0c0c0c", "ui", "rgba(237,237,237,0.48) on track"),
    ("line", "#212121", "#0a0a0a", "ui", "rgba(237,237,237,0.10) decorative"),
    ("line-strong", "#777777", "#0a0a0a", "ui", "rgba(237,237,237,0.48) controls"),
    ("nav ghost", "#d0d0d0", "#000000", "body", "header 13px"),
    ("clipper small", "#d0d0d0", "#0b0b0b", "body", "phone meta 9px"),
    ("studio zinc-400", "#d0d0d0", "#000000", "body", "tailwind zinc-400"),
    ("studio zinc-500", "#c4c4c4", "#000000", "body", "tailwind zinc-500"),
]


def report_pair(name: str, fg_h: str, bg_h: str, role: str, where: str) -> dict:
    fg, bg = parse_hex(fg_h), parse_hex(bg_h)
    ratio = wcag_ratio(fg, bg)
    lc = apca_lc(fg, bg)
    return {
        "name": name,
        "where": where,
        "fg": fg_h,
        "bg": bg_h,
        "role": role,
        "wcag": ratio,
        "wcag_v": wcag_verdict(ratio, role),
        "lc": lc,
        "apca_v": apca_verdict(lc, role),
    }


def main(argv: list[str]) -> int:
    if argv == ["--palette"]:
        rows = [report_pair(*item) for item in PAIRS]
        print(f"{'pair':<28} {'WCAG':>7} {'AA':>5} {'Lc':>7} {'APCA':>5}  use")
        for row in rows:
            print(
                f"{row['name']:<28} {row['wcag']:6.2f}:1 {row['wcag_v']:>5} "
                f"{row['lc']:+6.1f} {row['apca_v']:>5}  {row['where']}"
            )
        bad = [r for r in rows if r["wcag_v"] == "FAIL" or r["apca_v"] in ("FAIL", "WEAK")]
        print()
        print(f"{len(bad)} of {len(rows)} pairs fail WCAG AA or are WEAK/FAIL on APCA.")
        return 0 if not any(r["wcag_v"] == "FAIL" for r in rows if r["role"] != "ui" or r["wcag"] < 3) else 1

    if len(argv) != 2:
        print("usage: python tools/contrast_apca.py <fg> <bg> | --palette")
        return 2
    fg, bg = parse_hex(argv[0]), parse_hex(argv[1])
    ratio = wcag_ratio(fg, bg)
    lc = apca_lc(fg, bg)
    print(f"fg {fmt_hex(fg)} on bg {fmt_hex(bg)}")
    print(f"WCAG  {ratio:.2f}:1   normal {'PASS' if ratio >= 4.5 else 'FAIL'}   large/UI {'PASS' if ratio >= 3 else 'FAIL'}")
    print(f"APCA  Lc {lc:+.1f}   |Lc| body {apca_verdict(lc, 'body')}   large {apca_verdict(lc, 'large')}   UI {apca_verdict(lc, 'ui')}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
