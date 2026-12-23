// This engine answers Math.hypot with exactly three values through a long double, which is 128 bits wide here and
// emulated: 900 ns instead of 5, in what 3D code calls for every particle. Other counts take a quick path.
(function () {
  const exact = Math.hypot;
  const { hypot } = {
    hypot(x, y) {
      if (arguments.length === 3) {
        const z = arguments[2], sum = x * x + y * y + z * z;
        // No square has overflowed, and none that vanished matters.
        if (sum > 1e-280 && sum < 1e300) return Math.sqrt(sum);
        if (x === 0 && y === 0 && z === 0) return 0;
      }
      return exact.apply(Math, arguments);
    },
  };
  Object.defineProperty(Math, 'hypot', { value: hypot, writable: true, configurable: true });
})();
