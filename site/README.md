# heisenbench.puruvj.dev

The docs site. SvelteKit with ogygia's content layer and docs shell, served by a Cloudflare Worker.

It has its own `package.json` and lockfile, so the engine's install and CI never see it.

```bash
cd site
pnpm install
pnpm dev        # http://localhost:5173
pnpm check      # svelte-check, warnings fail
pnpm build      # prerenders every page into .cloudflare/output
pnpm preview    # runs the built Worker locally
pnpm deploy     # cf deploy
```

## Where things are

- `src/content/docs/`: the pages. A folder per section, a `+doc.svx` per page. The number in front
  of a folder sets the order, and `+meta.json` names the section.
- `src/routes/+page.svelte`: the home page. `src/lib/home/Ledger.svelte` is its one island.
- `src/lib/styles/`: the ledger look. `ledger.css` has the colours, `shell.css` dresses the docs
  shell, `prose.css` dresses the pages.
- `src/lib/ledger/`: the tally marks. They're drawn from the same random generator Heisenbench
  uses (sfc32, seed `0xabac`), so they come out the same on every build.

Two files are generated. Run the script again if you change what it reads:

- `pnpm tallies` writes `src/lib/styles/tallies.css`, the tally marks above each section heading.
- `pnpm fonts` writes the subset fonts in `src/lib/fonts/`.

## Deploying

`cloudflare.config.ts` names the Worker `heisenbench-site` and puts it on
`heisenbench.puruvj.dev`. The `puruvj.dev` zone has to be on the same Cloudflare account.

```bash
cd site
npx cf auth login   # once
pnpm build
pnpm deploy         # creates the Worker and the custom domain the first time
```

To deploy on every push instead, connect the repo in Workers Builds with `site` as the root
directory, `pnpm install && pnpm build` as the build command and `npx cf deploy` as the deploy
command.
