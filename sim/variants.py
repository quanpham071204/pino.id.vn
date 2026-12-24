"""Copy the accelerator RTL and make one copy per planted bug.

Usage: python3 variants.py <path to ic-dv-portfolio/SoC> <output dir>
Every edit must match exactly once, otherwise the script stops.
"""
import pathlib, sys

soc, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
E, R = "nna_engine.sv", "nna_regs.sv"

# name: (file, original text, edited text)
# cycles_m1 and write_busy are the exact edits in tools/formal_mutations.py.
# round_term and pool_min are named in verification/m3-results.json (UVM
# mutants) without their text, so they are re-created here from the name.
BUGS = {
    "base": None,
    "round_term": (E, "assign rounded = $signed(acc) + $signed(round_term);",
                      "assign rounded = $signed(acc);"),
    "pool_min": (E, "else if ($signed(v8) > $signed(pmax)) begin",
                    "else if ($signed(v8) < $signed(pmax)) begin"),
    "cycles_m1": (R, "cycles <= cyc_cnt + 32'd1;", "cycles <= cyc_cnt;"),
    "write_busy": (R, "if (apb_write && !busy) begin", "if (apb_write) begin"),
}

for name, edit in BUGS.items():
    d = out / name
    d.mkdir(parents=True, exist_ok=True)
    for f in ("nna.sv", R, E):
        text = (soc / "rtl" / f).read_text()
        if edit and edit[0] == f:
            if text.count(edit[1]) != 1:
                sys.exit(f"{name}: original text found {text.count(edit[1])} times in {f}")
            text = text.replace(edit[1], edit[2])
        (d / f).write_text(text)
print("variants:", ", ".join(BUGS))
