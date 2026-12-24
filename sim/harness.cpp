// Harness for the accelerator RTL (nna.sv) compiled with Verilator.
//
// It plays the two roles around the block: an APB master that programs three
// layers of the MNIST network, and the tensor RAM with the timing of
// rtl/soc/soc_tensor_mux.sv + soc_ram.sv (request cycle, then response cycle).
// After every layer it does what the project's UVM scoreboard does: run the C
// reference model on a copy of the RAM taken at the start of the layer, then
// compare all 65,536 bytes, the CYCLES register and the interrupt line.
#include <cstdint>
#include <cstring>
#include "Vbase.h"
#include "Vbase___024root.h"
#include "Vround_term.h"
#include "Vround_term___024root.h"
#include "Vpool_min.h"
#include "Vpool_min___024root.h"
#include "Vcycles_m1.h"
#include "Vcycles_m1___024root.h"
#include "Vwrite_busy.h"
#include "Vwrite_busy___024root.h"
#include "verilated.h"
extern "C" {
#include "nna_ref.h"
}
#include "mnist_layout.h"
#include "mnist_cfg.h"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#define API extern "C" EMSCRIPTEN_KEEPALIVE
#else
#define API extern "C"
#endif

double sc_time_stamp() { return 0; }

namespace {

constexpr uint32_t RAM = NNA_TENSOR_BYTES;
constexpr uint32_t MAX_CYCLES = 500000;

uint8_t params[MNIST_PARAMS_BYTES];
uint8_t image[MNIST_IMG_BYTES];
uint8_t dut[RAM], want[RAM], gold[RAM];
uint8_t exp_out[MNIST_FM1_BYTES + MNIST_FM2_BYTES + MNIST_OUT_BYTES];

// Four words per clock cycle: every port of the block plus the engine state.
//  0: bit 0 busy, 1 irq, 2 psel, 3 penable, 4 pwrite, 5 mem_valid,
//     6 mem_ready, 7..10 mem_wstrb, 11..13 state
//  1: 0..15 mem_addr offset in the tensor RAM, 16..27 paddr
//  2: pwdata during an APB write, prdata during an APB read
//  3: mem_wdata during a RAM write, mem_rdata when read data is valid
uint32_t trace[4][MAX_CYCLES];
uint32_t ncyc;

struct Layer {
    int32_t first, last;     // cycle of the start write, cycle done was seen
    int32_t busy;            // busy cycles counted here
    int32_t cycles_reg;      // CYCLES register read back over APB
    int32_t written;         // byte writes accepted by the RAM
    int32_t diff;            // bytes that differ in the whole-RAM compare
    int32_t irq_bad;         // cycles where irq != (done & irq_en)
    int32_t bad_cycle;       // cycle of the first wrong write, or -1
    int32_t bad_addr, bad_got, bad_want;
    int32_t reg_cycle;       // cycle in which CYCLES was read back
};
struct Result {
    int32_t digit, gold_digit, total, status, poke_cycle;
    Layer layer[3];
} res;

const nna_cfg_t NET[3] = {
    {MNIST_ADDR_IMG, MNIST_ADDR_W1, MNIST_ADDR_B1, MNIST_ADDR_FM1, 28, 28, 1, 8, NNA_KERNEL_3X3, MNIST_SHIFT1, 1, 1},
    {MNIST_ADDR_FM1, MNIST_ADDR_W2, MNIST_ADDR_B2, MNIST_ADDR_FM2, 13, 13, 8, 16, NNA_KERNEL_3X3, MNIST_SHIFT2, 1, 1},
    {MNIST_ADDR_FM2, MNIST_ADDR_W3, MNIST_ADDR_B3, MNIST_ADDR_OUT, 1, 1, 400, 10, NNA_KERNEL_1X1, MNIST_SHIFT3, 0, 0},
};

int argmax(const uint8_t *p) {
    int best = 0;
    for (int i = 1; i < 10; ++i)
        if ((int8_t)p[i] > (int8_t)p[best]) best = i;
    return best;
}

template <class V> struct Bench {
    VerilatedContext ctx;
    V top{&ctx};
    Layer *L = nullptr;
    bool overflow = false;

    void tick() {
        top.clk = 0;
        top.eval();
        const uint32_t busy = top.busy, valid = top.mem_valid, ready = top.mem_ready;
        const uint32_t addr = top.mem_addr & (RAM - 1), strb = top.mem_wstrb, wd = top.mem_wdata;
        const uint32_t st = top.rootp->nna__DOT__u_engine__DOT__state;
        if (ncyc < MAX_CYCLES) {
            trace[0][ncyc] = busy | (uint32_t)top.irq << 1 | (uint32_t)top.psel << 2 |
                             (uint32_t)top.penable << 3 | (uint32_t)top.pwrite << 4 |
                             valid << 5 | ready << 6 | strb << 7 | st << 11;
            trace[1][ncyc] = addr | (uint32_t)top.paddr << 16;
            trace[2][ncyc] = !top.psel ? 0 : top.pwrite ? top.pwdata : top.prdata;
            trace[3][ncyc] = strb ? wd : ready ? top.mem_rdata : 0;
        } else {
            overflow = true;
        }
        if (L) {
            L->busy += busy;
            // irq_en is never set by this harness, so irq must stay low.
            L->irq_bad += top.irq;
        }
        const bool req = busy && valid && !ready;
        top.clk = 1;
        top.eval();
        if (req) {
            uint32_t w;
            memcpy(&w, dut + (addr & ~3u), 4);
            top.mem_rdata = w;
            for (int i = 0; i < 4; ++i)
                if (strb >> i & 1) {
                    const uint32_t a = (addr & ~3u) + i;
                    const uint8_t v = wd >> (8 * i);
                    dut[a] = v;
                    if (L) {
                        L->written++;
                        if (L->bad_cycle < 0 && v != want[a]) {
                            L->bad_cycle = ncyc;
                            L->bad_addr = a;
                            L->bad_got = (int8_t)v;
                            L->bad_want = (int8_t)want[a];
                        }
                    }
                }
        }
        top.mem_ready = req;
        ++ncyc;
    }

    void apb_write(uint32_t a, uint32_t d) {
        top.psel = 1; top.penable = 0; top.pwrite = 1; top.paddr = a; top.pwdata = d; top.pstrb = 15;
        tick();
        top.penable = 1;
        tick();
        top.psel = 0; top.penable = 0; top.pwrite = 0;
    }
    uint32_t apb_read(uint32_t a) {
        top.psel = 1; top.penable = 0; top.pwrite = 0; top.paddr = a;
        tick();
        top.penable = 1;
        top.clk = 0;
        top.eval();
        const uint32_t v = top.prdata;
        tick();
        top.psel = 0; top.penable = 0;
        return v;
    }

    int run(bool poke) {
        top.resetn = 0; top.pprot = 0;
        for (int i = 0; i < 3; ++i) tick();
        top.resetn = 1;
        tick();
        uint8_t *keep = exp_out;
        for (int n = 0; n < 3; ++n) {
            const nna_cfg_t &c = NET[n];
            const uint32_t mode = c.pool << 17 | c.relu << 16 | c.shift << 8 | c.kernel;
            apb_write(0x08, c.src_addr);
            apb_write(0x0c, c.wgt_addr);
            apb_write(0x10, c.bias_addr);
            apb_write(0x14, c.dst_addr);
            apb_write(0x18, c.height << 8 | c.width);
            apb_write(0x1c, c.cout << 16 | c.cin);
            apb_write(0x20, mode);
            memcpy(want, dut, RAM);
            if (nna_run(&c, want)) return 2;
            L = &res.layer[n];
            memset(L, 0, sizeof *L);
            L->bad_cycle = -1;
            L->first = ncyc;
            apb_write(0x00, 1);
            // The extra test: change the shift amount a little after the
            // start. The specification says this write must be ignored.
            if (poke && n == 1) {
                for (int i = 0; i < 400; ++i) tick();
                res.poke_cycle = ncyc;
                apb_write(0x20, mode - (1u << 8));
            }
            uint32_t guard = 0;
            while (top.busy) {
                tick();
                if (++guard > MAX_CYCLES) return 3;
            }
            const uint32_t status = apb_read(0x04);
            L->cycles_reg = apb_read(0x24);
            L->reg_cycle = ncyc - 1;
            apb_write(0x04, 2);
            L->last = ncyc;
            if ((status & 7) != 2) return 4;
            for (uint32_t i = 0; i < RAM; ++i) L->diff += dut[i] != want[i];
            const uint32_t off = c.dst_addr - MNIST_TENSOR_BASE;
            const uint32_t len = n == 0 ? MNIST_FM1_BYTES : n == 1 ? MNIST_FM2_BYTES : MNIST_OUT_BYTES;
            memcpy(keep, want + off, len);
            keep += len;
            L = nullptr;
            // Go on from what the hardware wrote, as in the UVM test bench.
        }
        for (int i = 0; i < 4; ++i) tick();
        return overflow ? 5 : 0;
    }
};

template <class V> int simulate(bool poke) {
    static Bench<V> *b;  // built once: elaboration is the slow part
    if (!b) b = new Bench<V>;
    b->overflow = false;
    b->L = nullptr;
    return b->run(poke);
}

}  // namespace

API uint8_t *sim_params() { return params; }
API uint8_t *sim_image() { return image; }
API uint8_t *sim_ram() { return dut; }
API uint8_t *sim_expected() { return exp_out; }
API uint32_t *sim_trace(int word) { return trace[word]; }
API int32_t *sim_result() { return (int32_t *)&res; }

// variant: 0 as designed, 1 round_term, 2 pool_min, 3 cycles_m1, 4 write_busy
API int sim_run(int variant, int poke) {
    memset(&res, 0, sizeof res);
    memset(dut, 0, RAM);
    memcpy(dut, params, sizeof params);
    memcpy(dut + MNIST_OFF_IMG, image, sizeof image);
    memcpy(gold, dut, RAM);
    for (const nna_cfg_t &c : NET) nna_run(&c, gold);
    res.gold_digit = argmax(gold + MNIST_OFF_OUT);
    ncyc = 0;
    int e;
    switch (variant) {
        case 0: e = simulate<Vbase>(poke); break;
        case 1: e = simulate<Vround_term>(poke); break;
        case 2: e = simulate<Vpool_min>(poke); break;
        case 3: e = simulate<Vcycles_m1>(poke); break;
        case 4: e = simulate<Vwrite_busy>(poke); break;
        default: e = 1;
    }
    res.digit = argmax(dut + MNIST_OFF_OUT);
    res.total = ncyc;
    res.status = e;
    return e;
}
