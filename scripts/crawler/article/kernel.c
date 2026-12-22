// clang --target=wasm32 -O3 -msimd128 -ffast-math -nostdlib -fno-builtin -Wl,--no-entry -Wl,--export=run -Wl,--export=forest -Wl,--export=heap -Wl,--export-memory -Wl,-z,stack-size=65536 -o kernel.wasm kernel.c
#include <wasm_simd128.h>

#define H 64
#define V (H / 4)
extern unsigned char __heap_base;
int heap(void) { return (int)&__heap_base; }

// y += W x, with W stored one column after another. Zero inputs are skipped: half of them are, after the rectifier.
static inline void affine(float *restrict y, const float *restrict w, const float *restrict x, int columns) {
  int live[256], m = 0;
  for (int c = 0; c < columns; c++) { live[m] = c; m += x[c] != 0; }
  live[m] = live[m + 1] = live[m + 2] = 0;
  v128_t sum[V];
  for (int r = 0; r < V; r++) sum[r] = wasm_v128_load(y + r * 4);
  int i = 0;
  for (; i + 4 <= m; i += 4) {
    const float *a = w + live[i] * H, *b = w + live[i + 1] * H, *c = w + live[i + 2] * H, *d = w + live[i + 3] * H;
    v128_t p = wasm_f32x4_splat(x[live[i]]), q = wasm_f32x4_splat(x[live[i + 1]]), s = wasm_f32x4_splat(x[live[i + 2]]), t = wasm_f32x4_splat(x[live[i + 3]]);
    for (int r = 0; r < V; r++) {
      v128_t left = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(a + r * 4), p), wasm_f32x4_mul(wasm_v128_load(b + r * 4), q));
      v128_t right = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(c + r * 4), s), wasm_f32x4_mul(wasm_v128_load(d + r * 4), t));
      sum[r] = wasm_f32x4_add(sum[r], wasm_f32x4_add(left, right));
    }
  }
  for (; i < m; i++) {
    const float *a = w + live[i] * H;
    v128_t p = wasm_f32x4_splat(x[live[i]]);
    for (int r = 0; r < V; r++) sum[r] = wasm_f32x4_add(sum[r], wasm_f32x4_mul(wasm_v128_load(a + r * 4), p));
  }
  for (int r = 0; r < V; r++) wasm_v128_store(y + r * 4, sum[r]);
}

static inline void add(float *y, const float *x) { for (int r = 0; r < H; r += 4) wasm_v128_store(y + r, wasm_f32x4_add(wasm_v128_load(y + r), wasm_v128_load(x + r))); }
static inline void rectify(float *y) { for (int r = 0; r < H; r += 4) wasm_v128_store(y + r, wasm_f32x4_pmax(wasm_f32x4_splat(0), wasm_v128_load(y + r))); }

// w: input, then per layer three taps, page context, their shared bias, mix and its bias, then output.
void run(const float *w, const float *input, int width, int n, const int *dilations, int layers, float *h, float *next, float *out) {
  for (int i = 0; i < n; i++) {
    float *y = h + i * H;
    for (int r = 0; r < H; r++) y[r] = w[width * H + r];
    affine(y, w, input + i * width, width);
    rectify(y);
  }
  w += (width + 1) * H;
  for (int l = 0; l < layers; l++) {
    const float *context = w + 3 * H * H, *bias = context + H * H, *mix = bias + H, *mixBias = mix + H * H;
    float mean[H] = {0}, shared[H], q[H];
    for (int i = 0; i < n; i++) add(mean, h + i * H);
    for (int r = 0; r < H; r++) { mean[r] /= n; shared[r] = bias[r]; }
    affine(shared, context, mean, H);
    for (int i = 0; i < n; i++) {
      float *y = next + i * H;
      for (int r = 0; r < H; r++) { q[r] = shared[r]; y[r] = h[i * H + r] + mixBias[r]; }
      for (int tap = 0; tap < 3; tap++) {
        int j = i + (tap - 1) * dilations[l];
        if (j >= 0 && j < n) affine(q, w + tap * H * H, h + j * H, H);
      }
      rectify(q);
      affine(y, mix, q, H);
    }
    float *swap = h;
    h = next;
    next = swap;
    w = mixBias + H;
  }
  for (int i = 0; i < n; i++) {
    float z = w[H];
    for (int r = 0; r < H; r++) z += w[r] * h[i * H + r];
    out[i] = z;
  }
}

typedef struct { float threshold; short feature, left, right, unused; } Node;

static inline int step(const Node *tree, const float *row, int i) {
  const Node *n = tree + (i < 0 ? 0 : i);
  int to = row[n->feature] <= n->threshold ? n->left : n->right;
  return i < 0 ? i : to;
}

// Adds each tree's leaf value to every row's total, four rows at a time.
void forest(const Node *nodes, const float *values, const int *nodeStart, const int *leafStart, int trees, const float *rows, int width, int n, double *out) {
  for (int t = 0; t < trees; t++) {
    const Node *tree = nodes + nodeStart[t];
    const float *leaf = values + leafStart[t];
    int start = nodeStart[t + 1] > nodeStart[t] ? 0 : -1, k = 0;
    for (; k + 4 <= n; k += 4) {
      const float *r = rows + k * width;
      int a = start, b = start, c = start, d = start;
      while ((a & b & c & d) >= 0) {
        a = step(tree, r, a);
        b = step(tree, r + width, b);
        c = step(tree, r + 2 * width, c);
        d = step(tree, r + 3 * width, d);
      }
      out[k] += leaf[-a - 1];
      out[k + 1] += leaf[-b - 1];
      out[k + 2] += leaf[-c - 1];
      out[k + 3] += leaf[-d - 1];
    }
    for (; k < n; k++) {
      int a = start;
      while (a >= 0) a = step(tree, rows + k * width, a);
      out[k] += leaf[-a - 1];
    }
  }
}
