# Example scenarios

Drills to copy, learn from and share. Files here aren't in the app's lobby. Only
`scenarios/` is.

| File | What it is |
| --- | --- |
| `starter-drill.json` | The smallest useful drill: small targets on a grid in an empty arena. Start here. |

## Make it yours

1. Copy `starter-drill.json` into `scenarios/` and give it a new file name, like `scenarios/wide-flicks.json`.
2. Change `name` and `description` in both `item` and `scene`.
3. Make a new `shareCode` from the name and update `shareCode`, `sceneKey` and `sceneHash`.
4. Set `authorNickname` to the creator name you want shown.
5. Check it:

```bash
node scripts/build-scenarios.mjs --check
```

## Sharing a drill without a pull request

Share the file with other players; they can drop it into their own `scenarios/` folder
and play it.
