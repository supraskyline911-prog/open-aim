# Scenarios

One file per drill. Every file here shows up in the app's lobby next to the built-in training.

| Group | Files |
| --- | --- |
| Micro-adjustment | `micro-*`, `head-level-micro` |
| Drift (dynamic clicking) | `drift-*` |
| Strafers | `stop-and-go-strafer`, `jumping-strafer` |
| Anti-flash | `*-flash*`, `*-vs-flashes` |
| Peek duels | `*-peekers` |

Want to add one? Add a JSON file with `item` and `scene`; `node scripts/build-scenarios.mjs --check` validates it.
