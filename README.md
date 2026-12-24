# pino.id.vn

The source of my portfolio site. Plain HTML, CSS and JavaScript with no build
step: edit a file, commit, and the site is updated.

The map on the front page is the accelerator from
[ic-dv-portfolio](https://github.com/quanpham071204/ic-dv-portfolio), compiled
from its SystemVerilog to WebAssembly and compared with the project's C
reference model in the visitor's browser.

| File | What it holds |
|---|---|
| `index.html` | All the text and links |
| `style.css` | Layout. The colours are the variables at the top |
| `app.js` | The map, the drawing pad, the simulator worker and the waveform. The text beside each planted bug is in `CASES` |
| `chip-data.js` | Generated: 1,000 test digits, network weights, recorded results and the compiled accelerator |
| `404.html`, `CNAME`, `.nojekyll`, `robots.txt`, `sitemap.xml` | For hosting on GitHub Pages |
| `sim/` | How `chip-data.js` is made |

## See it on your own computer

Open `index.html` in a browser. Nothing needs to be installed.

## Rebuild the simulator

Only needed after a change to the RTL. It takes Verilator 5, Emscripten, g++,
Node and Python 3, and a clone of `ic-dv-portfolio` next to this folder, at a
path without spaces.

```bash
sh sim/build.sh ../ic-dv-portfolio/SoC    # five versions of the RTL, 20 images each as a check
sh sim/record.sh ../ic-dv-portfolio/SoC   # all 1,000 images, then writes chip-data.js
```

`sim/variants.py` holds the planted bugs. Two are the exact edits used by the
project's formal checks. The other two are named in the project's UVM results
without their text, so they were written again from the name.

`sim/runs/` holds the recorded result of every image. `v` is the version of the
RTL and `p1` means the test also changes a setting while the chip is busy. The
unchanged RTL passes that test too (`v0_p1.csv`).

## Credits

- Accelerator RTL, C reference model and trained network: `ic-dv-portfolio`, Apache-2.0.
- Digits: the first 1,000 MNIST test images by Yann LeCun, Corinna Cortes and Christopher Burges, CC BY-SA 3.0.
- Type: Hubot Sans and Mona Sans by GitHub, SIL Open Font License (`fonts/OFL.txt`).
- The simulator contains the Verilator runtime, LGPL-3.0 or Artistic-2.0.
- The page was drafted with Claude.
