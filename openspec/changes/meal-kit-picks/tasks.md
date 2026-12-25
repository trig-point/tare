## 1. Meal-kit cart and picks

- [x] 1.1 Cart writes that reach the cart the vendor's site shows, read back after each write, with order confirmation using that cart; a PR in the owner's separate private cart tool repository, not this one. Builds on that tool's existing cart tools and sign-in; no new package. (complexity: standard) (gate: none) Done: Dec 24 (MHA-273). One live add and remove was checked, and the cart ended as it started.
- [x] 1.3 The menu read gives protein, ingredients, allergens and extra cost, a missing value stays missing, and the cart read shows the site's cart; a PR in the owner's cart tool repository, not this one. Found while starting 1.2. Builds on that tool's existing reads; no new package. (depends on: 1.1) (complexity: standard) (gate: none) Done: Dec 24 (MHA-565).
- [x] 1.2 Weekly picks ranked against Tare's targets, the person's history, ratings and dietary rules, with a yes before the cart changes; a PR in the owner's separate private agent tooling repository, not this one. Builds on Tare's MCP operations and the existing private meal nutrition skill. (depends on: 1.1, 1.3) (complexity: standard) (gate: none) Done: Dec 24 (MHA-266, the private tooling repository's #763, d800901f). It ran read-only on the real menu; the first real cart change followed the person's yes and read back as matching.
- [x] 1.4 The private cart tool works from an agent session's network proxy, and an optional private list names plain ingredients whose contents need no listing; a sign-in failure shows its status. One PR in the owner's separate private agent tooling repository, with a small one in the cart tool repository if needed. Found on the first real run. Builds on 1.2 and Node's own proxy support; no new package. (depends on: 1.2) (complexity: standard) (gate: none) Done: Dec 24 (MHA-567, the private tooling repository's #769, 1f6744cc, and the cart tool repository's #6, 50f2d59).

## Keel

```json keel
{
  "version": 1,
  "tasks": [
    { "task": "1.1", "ticket": "MHA-273", "noPr": null, "dependsOn": [], "complexity": "standard", "gate": "none" },
    { "task": "1.3", "ticket": "MHA-565", "noPr": null, "dependsOn": ["1.1"], "complexity": "standard", "gate": "none" },
    { "task": "1.2", "ticket": "MHA-266", "noPr": null, "dependsOn": ["1.1", "1.3"], "complexity": "standard", "gate": "none" },
    { "task": "1.4", "ticket": "MHA-567", "noPr": null, "dependsOn": ["1.2"], "complexity": "standard", "gate": "none" }
  ]
}
```
