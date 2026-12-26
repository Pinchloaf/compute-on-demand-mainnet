// --import preload: shift this process's wall clock by COD_CLOCK_SKEW_MS (chaos: clock skew between nodes)
const skew = Number(process.env.COD_CLOCK_SKEW_MS || 0);
if (skew) { const real = Date.now; Date.now = () => real() + skew; }
