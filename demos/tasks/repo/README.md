# demo-unitconv

A tiny unit-converter CLI for the TeamEngage tasks demo.

```bash
node unitconv.js time 90 minutes hours
node --test
```

Converter files live in `src/converters/`. The loader reads every converter file in that folder, so a new converter does not need a registry edit.
