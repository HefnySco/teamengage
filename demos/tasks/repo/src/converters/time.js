export default {
  name: "time",
  units: {
    seconds: {
      toBase: (value) => value,
      fromBase: (value) => value,
    },
    minutes: {
      toBase: (value) => value * 60,
      fromBase: (value) => value / 60,
    },
    hours: {
      toBase: (value) => value * 3600,
      fromBase: (value) => value / 3600,
    },
  },
};
