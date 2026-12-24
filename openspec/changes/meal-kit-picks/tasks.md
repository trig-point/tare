## 1. Meal-kit cart and picks

- [ ] 1.1 Cart writes that reach the cart the vendor's site shows, read back after each write, with order confirmation using that cart; a PR in the owner's separate private cart tool repository, not this one. Builds on that tool's existing cart tools and sign-in; no new package. (complexity: standard) (gate: none)
- [ ] 1.2 Weekly picks ranked against Tare's targets, the person's history, ratings and dietary rules, with a yes before the cart changes; a PR in the owner's separate private agent tooling repository, not this one. Builds on Tare's MCP operations and the existing private meal nutrition skill. (depends on: 1.1) (complexity: standard) (gate: none)

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "MHA-273", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none", "waitsFor": "the owner's yes to one live cart write" },
    { "task": "1.2", "ticket": "MHA-266", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" }
  ]
}
```
