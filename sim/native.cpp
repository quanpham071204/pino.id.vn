// Native run over the first 1,000 MNIST test images, for every variant.
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
extern "C" {
uint8_t *sim_params(); uint8_t *sim_image(); uint8_t *sim_ram();
int32_t *sim_result(); int sim_run(int, int);
}
static std::vector<uint8_t> load(const char *dir, const char *f) {
    char p[600]; snprintf(p, sizeof p, "%s/%s", dir, f);
    FILE *h = fopen(p, "rb"); if (!h) { perror(p); exit(1); }
    std::vector<uint8_t> v; uint8_t b[65536]; size_t n;
    while ((n = fread(b, 1, sizeof b, h)) > 0) v.insert(v.end(), b, b + n);
    fclose(h); return v;
}
int main(int c, char **a) {
    // native <mnist dir> <variant> <poke> <count> <out.csv>
    auto P = load(a[1], "mnist_params.bin"), I = load(a[1], "test_images_1000.bin"),
         Y = load(a[1], "test_labels_1000.bin"), G = load(a[1], "ref_logits_1000.bin");
    memcpy(sim_params(), P.data(), P.size());
    const int variant = atoi(a[2]), poke = atoi(a[3]), count = atoi(a[4]);
    FILE *out = fopen(a[5], "w");
    fprintf(out, "i,label,digit,gold,diff1,diff2,diff3,cyc_bad,irq_bad,b1,b2,b3,reg1,reg2,reg3,total,ref_ok\n");
    int right = 0, failed = 0, wrongbytes = 0, refok = 0, goldright = 0;
    for (int i = 0; i < count; ++i) {
        memcpy(sim_image(), I.data() + i * 784, 784);
        int e = sim_run(variant, poke);
        if (e) { printf("image %d: error %d\n", i, e); return 1; }
        const int32_t *r = sim_result();
        const int32_t *L = r + 5;  // 12 ints per layer
        int diff[3], cyc = 0, irq = 0;
        for (int n = 0; n < 3; ++n) { diff[n] = L[n*12+5]; cyc += L[n*12+2] != L[n*12+3]; irq += L[n*12+6] != 0; }
        const bool ref = !memcmp(sim_ram() + 0x2400, G.data() + i * 10, 10);
        fprintf(out, "%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d\n", i, Y[i], r[0], r[1], diff[0], diff[1], diff[2], cyc, irq,
                L[2], L[14], L[26], L[3], L[15], L[27], r[2], ref);
        right += r[0] == Y[i]; goldright += r[1] == Y[i]; refok += ref;
        wrongbytes += diff[0] + diff[1] + diff[2] > 0;
        failed += diff[0] + diff[1] + diff[2] > 0 || cyc || irq;
    }
    fclose(out);
    printf("variant %d poke %d: %d images, digits right %d (model alone %d), images with wrong bytes %d, images failing any check %d, logits equal to repo reference %d\n",
           variant, poke, count, right, goldright, wrongbytes, failed, refok);
}
