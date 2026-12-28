"""Make the Quartermaster fonts from the IBM Plex originals: python3 tighten-fonts.py ORIGINALS OUTPUT

The game draws each letter about 0.6 px too wide at the size of the addon. The cut gives the text its designed width.
The license reserves the name Plex, so the changed fonts have their own name. It needs fonttools.
"""
import sys
from pathlib import Path

from fontTools.ttLib import TTFont

CUT = 30  # Units of a 1000-unit em.
FACES = {
    "IBMPlexSans-Regular": "QuartermasterSans-Regular",
    "IBMPlexSans-SemiBold": "QuartermasterSans-SemiBold",
    "IBMPlexSansCondensed-Medium": "QuartermasterSansCondensed-Medium",
    "IBMPlexSansCondensed-Bold": "QuartermasterSansCondensed-Bold",
}


def tighten(source: Path, target: Path) -> None:
    font = TTFont(source, recalcTimestamp=False)
    metrics, glyphs = font["hmtx"].metrics, font["glyf"]
    left = CUT // 2
    for name, (advance, bearing) in list(metrics.items()):
        if advance <= CUT * 3:
            continue
        metrics[name] = (advance - CUT, bearing - left)
        glyph = glyphs[name]
        if glyph.numberOfContours > 0:
            glyph.coordinates.translate((-left, 0))
            glyph.recalcBounds(glyphs)
    family, style = target.stem.split("-")
    names = font["name"]
    for record in list(names.names):
        if record.nameID in (1, 3, 4, 6, 16):
            value = {1: family, 16: family, 6: target.stem}.get(record.nameID, f"{family} {style}")
            names.setName(value, record.nameID, record.platformID, record.platEncID, record.langID)
        elif record.nameID == 7:
            names.removeNames(7)
    font.save(target)


originals, output = Path(sys.argv[1]), Path(sys.argv[2])
for old, new in FACES.items():
    tighten(originals / f"{old}.ttf", output / f"{new}.ttf")
