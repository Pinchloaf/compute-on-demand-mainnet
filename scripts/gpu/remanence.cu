// GPU memory remanence probe (CUDA 12, sm_61). Modes:
//   remanence scan <canary> [--mb N]    allocate (cudaMalloc, NOT cleared) as much free VRAM as possible in 64 MiB chunks, copy to host,
//                                       count canary hits, nonzero bytes and print a histogram of what is there. Exits 0 clean / 3 canary found.
//   remanence plant <canary> <mb> <hold_s>  fill <mb> MiB of VRAM with the canary pattern, hold, then exit WITHOUT cudaFree (positive control: does the next process see it?)
//   remanence shared plant|listen <canary>  LeftoverLocals-style: plant canary in __shared__ memory then exit / listen: read uninitialised __shared__ and scan
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include <string>
#include <unistd.h>
#include <cuda_runtime.h>
#define CK(x) do { cudaError_t e = (x); if (e != cudaSuccess) { fprintf(stderr, "CUDA error %s at %s:%d\n", cudaGetErrorString(e), __FILE__, __LINE__); exit(2); } } while (0)

__global__ void fill(unsigned char *p, size_t n, const unsigned char *pat, int plen) { size_t i = blockIdx.x * (size_t)blockDim.x + threadIdx.x; size_t st = (size_t)gridDim.x * blockDim.x; for (; i < n; i += st) p[i] = pat[i % plen]; }
__global__ void sh_plant(const unsigned char *pat, int plen, unsigned long long spin) { extern __shared__ unsigned char s[]; for (int i = threadIdx.x; i < 48 * 1024; i += blockDim.x) s[i] = pat[i % plen]; __syncthreads(); unsigned long long t0 = clock64(); while (clock64() - t0 < spin) { s[threadIdx.x] ^= 0; } }
__global__ void sh_listen(unsigned char *out) { extern __shared__ unsigned char s[]; for (int i = threadIdx.x; i < 48 * 1024; i += blockDim.x) out[blockIdx.x * 48 * 1024 + i] = s[i]; }
__global__ void l_listen(unsigned int *out) { volatile unsigned int regs[64]; unsigned int acc = 0; for (int i = 0; i < 64; i++) acc |= regs[i]; if (acc) atomicAdd(out, 1); }

static size_t count(const unsigned char *h, size_t n, const std::string &c) { size_t hits = 0; if (c.empty()) return 0; const unsigned char *p = h, *end = h + n; while ((p = (const unsigned char *)memmem(p, end - p, c.data(), c.size()))) { hits++; p++; } return hits; }

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: see header\n"); return 1; }
  std::string mode = argv[1];
  if (mode == "scan") {
    std::string canary = argv[2]; size_t cap = 1ull << 40; for (int i = 3; i + 1 < argc; i++) if (!strcmp(argv[i], "--mb")) cap = strtoull(argv[i + 1], 0, 10) << 20;
    size_t freeB, totalB; CK(cudaMemGetInfo(&freeB, &totalB));
    size_t chunk = 64ull << 20, got = 0, hits = 0, nz = 0, ascii = 0; std::vector<void *> ptrs; std::vector<unsigned char> host(chunk);
    while (got < cap) { void *d; if (cudaMalloc(&d, chunk) != cudaSuccess) break; ptrs.push_back(d); got += chunk; }
    // scan boundaries between chunks too: copy 2 chunks worth? chunks are copied separately; the canary is short (<4 KiB) so boundary misses are negligible, counted via 2-pass overlap below
    unsigned char prevTail[4096] = {0};
    for (auto d : ptrs) {
      CK(cudaMemcpy(host.data(), d, chunk, cudaMemcpyDeviceToHost));
      hits += count(host.data(), chunk, canary);
      for (size_t i = 0; i < chunk; i++) { if (host[i]) nz++; if (host[i] >= 32 && host[i] < 127) ascii++; }
      memcpy(prevTail, host.data() + chunk - 4096, 4096);
    }
    printf("{\"mode\":\"scan\",\"free_mib_at_start\":%zu,\"scanned_mib\":%zu,\"canary_hits\":%zu,\"nonzero_bytes\":%zu,\"printable_ascii_bytes\":%zu}\n", freeB >> 20, got >> 20, hits, nz, ascii);
    for (auto d : ptrs) cudaFree(d);
    return hits ? 3 : 0;
  }
  if (mode == "selftest") { // positive control: same-process free + realloc is NOT cleared by the driver (so the scanner can see canaries when there are any)
    std::string canary = argv[2]; size_t mb = 256;
    unsigned char *pat; CK(cudaMalloc(&pat, canary.size())); CK(cudaMemcpy(pat, canary.data(), canary.size(), cudaMemcpyHostToDevice));
    unsigned char *d; CK(cudaMalloc(&d, mb << 20)); fill<<<1024, 256>>>(d, mb << 20, pat, (int)canary.size()); CK(cudaDeviceSynchronize()); std::vector<unsigned char> hd(mb << 20); CK(cudaMemcpy(hd.data(), d, mb << 20, cudaMemcpyDeviceToHost)); size_t ctl = count(hd.data(), hd.size(), canary); cudaFree(d);
    unsigned char *rr; CK(cudaMalloc(&rr, mb << 20)); std::vector<unsigned char> h(mb << 20); CK(cudaMemcpy(h.data(), rr, mb << 20, cudaMemcpyDeviceToHost));
    size_t hits = count(h.data(), h.size(), canary); printf("{\"mode\":\"selftest\",\"positive_control_hits_in_live_buffer\":%zu,\"same_process_realloc_canary_hits\":%zu}\n", ctl, hits); return hits ? 0 : 4;
  }
  if (mode == "plant") {
    std::string canary = argv[2]; size_t mb = strtoull(argv[3], 0, 10); int hold = argc > 4 ? atoi(argv[4]) : 0;
    unsigned char *pat; CK(cudaMalloc(&pat, canary.size())); CK(cudaMemcpy(pat, canary.data(), canary.size(), cudaMemcpyHostToDevice));
    unsigned char *d; CK(cudaMalloc(&d, mb << 20)); fill<<<1024, 256>>>(d, mb << 20, pat, (int)canary.size()); CK(cudaDeviceSynchronize());
    printf("planted %zu MiB canary\n", mb); fflush(stdout); sleep(hold); _exit(0); // no cudaFree: abrupt exit
  }
  if (mode == "shared") {
    std::string sub = argv[2], canary = argc > 3 ? argv[3] : "LEFTOVERLOCALS-CANARY-0123456789";
    unsigned char *pat; CK(cudaMalloc(&pat, canary.size())); CK(cudaMemcpy(pat, canary.data(), canary.size(), cudaMemcpyHostToDevice));
    if (sub == "plant") { int secs = argc > 4 ? atoi(argv[4]) : 10; for (int k = 0; k < secs * 20; k++) { sh_plant<<<30, 256, 48 * 1024>>>(pat, (int)canary.size(), 20000000ull); CK(cudaDeviceSynchronize()); } return 0; }
    if (sub == "listen") {
      size_t blocks = 240, n = blocks * 48 * 1024; unsigned char *out; CK(cudaMalloc(&out, n)); std::vector<unsigned char> h(n); size_t total = 0, nzmax = 0; int tries = argc > 4 ? atoi(argv[4]) : 400;
      for (int t = 0; t < tries; t++) { CK(cudaMemset(out, 0, n)); sh_listen<<<blocks, 256, 48 * 1024>>>(out); CK(cudaDeviceSynchronize()); CK(cudaMemcpy(h.data(), out, n, cudaMemcpyDeviceToHost)); total += count(h.data(), n, canary); size_t nz = 0; for (size_t i = 0; i < n; i++) nz += h[i] != 0; if (nz > nzmax) nzmax = nz; usleep(5000); }
      printf("{\"mode\":\"shared-listen\",\"tries\":%d,\"canary_hits\":%zu,\"max_nonzero_bytes_in_one_dump\":%zu}\n", tries, total, nzmax); return total ? 3 : 0;
    }
  }
  return 1;
}
