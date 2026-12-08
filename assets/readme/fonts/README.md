# Figure fonts

`make_readme_art.py` draws the README's figures with the brand's own families, so it carries them here instead of reading the system's fonts.
Each file is the Latin subset of the variable font Google Fonts serves; all three are open fonts under the SIL Open Font License 1.1.

| File | Font | Licence |
| --- | --- | --- |
| `HankenGrotesk-Variable.woff2` | Hanken Grotesk, weights 100 to 900 | `OFL-HankenGrotesk.txt` |
| `Newsreader-Variable.woff2` | Newsreader, weights 200 to 800, optical sizes 6 to 72 | `OFL-Newsreader.txt` |
| `JetBrainsMono-Variable.woff2` | JetBrains Mono, weights 400 to 800 | `OFL-JetBrainsMono.txt` |

The subsets hold Latin only, so the script refuses any character outside printable ASCII and a few marks it checks for.
