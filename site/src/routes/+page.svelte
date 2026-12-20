<script lang="ts">
	/**
	 * The home page, as one long ledger sheet: ruled paper and a red margin line down the left. The
	 * parts run into each other, with no boxes between them. Every number
	 * on it comes from a real run, and the line under it says which.
	 */
	import Tally from '#lib/ledger/Tally.svelte';
	import Ledger from '#lib/home/Ledger.svelte' with { wake: 'visible' };
	import { version } from '#lib/version.ts';

	const title = 'heisenbench: count the work, not the clock';
	const description =
		'Heisenbench counts the work your JavaScript and TypeScript functions do, line by line, instead of timing them. Same code, same input, same count, on any machine.';

	const layers = [
		['steps', 'how much work each function and line does', '/cli/run'],
		['engine health', 'whether v8 gave up optimising something', '/cli/layers#heisenbench-health'],
		['time', 'how long it really takes, pr and main taking turns', '/cli/layers#heisenbench-time'],
		['real bytes', 'what v8 really allocates', '/cli/run#measure'],
		['leaks', 'memory that grows every call, and who holds it', '/cli/run#measure'],
		['growth', 'linear, n log n, quadratic or worse', '/cli/layers#heisenbench-growth'],
		['contracts', 'a speed limit written on the function', '/cli/layers#heisenbench-contracts'],
		['worst-case search', 'the input that costs the most', '/cli/layers#heisenbench-search'],
		['blame', 'which hunks of a pr did it', '/cli/blame'],
		['upgrades', 'what a dependency bump costs', '/cli/upgrades'],
		['mutation score', 'would your benches even notice?', '/cli/mutate'],
		['history', 'git blame, but for steps', '/cli/history'],
		['proof', 'is the faster version really the same?', '/cli/prove'],
		['receipts', 'a release\u2019s counts anyone can check', '/cli/receipts']
	];
</script>

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={description} />
	<meta property="og:title" content={title} />
	<meta property="og:description" content={description} />
	<meta property="og:url" content="https://heisenbench.puruvj.dev/" />
</svelte:head>

<div class="home">
	<div class="page">
		<!-- the name, what it does differently, and the proof on the right -->
		<section class="hero">
			<div class="intro">
				<h1 class="word">heisenbench</h1>
				<p class="tag">count the <span class="u">work</span>, not the clock.</p>
				<p class="lede">
					Timing a function gives you a new answer every run. Heisenbench counts the steps it takes
					instead, and which line they happened on. Same code, same count, on any machine. So a 1%
					slowdown shows up on the exact line that caused it.
				</p>
				<div class="install">
					<code><span class="dollar">$</span> npm i -D heisenbench</code>
					<span class="needs">needs node 26.4+ · v{version}</span>
				</div>
				<div class="ctas">
					<a class="cta primary" href="/start/getting-started">get started</a>
					<a class="cta" href="/start/introduction">why count instead of time?</a>
				</div>
			</div>
			<div class="cmp">
				<Ledger />
				<p class="note">
					Both columns are real: the <a href="/start/getting-started">getting started</a> case, run
					24 times on one laptop with nothing changed. The stopwatch is the median time per call
					from <code>--measure time</code>. The same machine, the same code, and the clock still
					won't agree with itself.
				</p>
			</div>
		</section>

		<section class="sec">
			<div class="copy">
				<h2 class="display mid">it counts</h2>
				<p>
					Every function counts its own work. Your code gets rewritten so each block adds its price to a counter when it runs. Nothing
					moves to a new line, so the count lands on your real line.
				</p>
			</div>
			<div class="viz">
				<pre class="snip"><code
						>for (const t of row.tags) {'{'}<mark>$a$s[0]>$a$R.cap&&$a$R.over();$a$c[2]++,$a$s[0]+=7;</mark>
  s += t.length;
{'}'}</code
					></pre>
			</div>
		</section>

		<section class="sec">
			<div class="copy">
				<h2 class="display mid">held still</h2>
				<p>
					Nothing outside your code can move the count. A count only means something if it can't wobble, so
					everything that could is held still.
				</p>
			</div>
			<div class="viz">
				<ul class="ticks">
					<li>the clock starts at 2024-01-01 and moves 1 ms per read</li>
					<li>random numbers come from one seed, <code>0xabac</code></li>
					<li>timers run on a fake loop, in order</li>
					<li>file reads get recorded once and played back</li>
					<li>every run starts with fresh modules</li>
				</ul>
			</div>
		</section>

		<section class="sec">
			<div class="copy">
				<h2 class="display mid">the line</h2>
				<p>
					It names the line. When something changes, you don't get a vague "slower". You get the line, and how many
					steps it added.
				</p>
			</div>
			<div class="viz">
				<table class="mini">
					<thead><tr><th>line</th><th>Δ steps</th><th></th></tr></thead>
					<tbody>
						<tr><td><code>src/rank.ts:11</code></td><td class="num">+400</td><td>new code</td></tr>
						<tr><td><code>src/rank.ts:12</code></td><td class="num">+120</td><td>new code</td></tr>
					</tbody>
				</table>
				<p class="small">
					One extra loop, from <a href="/start/getting-started#now-change-something">getting started</a>.
				</p>
			</div>
		</section>

		<!-- the story: a slowdown a timer can't see -->
		<section class="sec">
			<div class="copy">
				<h2 class="display mid">a real one</h2>
				<p>
					Three lines a timer would never have caught. I planted a slowdown in <code>match_one</code>, which ogygia's router calls for every
					route until one matches. Heisenbench only ran the 2 bench files (out of 11) that reach it.
				</p>
				<p>
					It put 55,962 of the 56,592 extra steps on line 140, the new loop. The timer, measuring the
					same two versions in the same job, called it a tie. The case only grew 1.1%, and its
					timings wobble by 7% on their own.
				</p>
			</div>
			<div class="viz">
				<table class="mini wide">
					<thead><tr><th>case</th><th>self steps</th><th>Δ</th></tr></thead>
					<tbody>
						<tr>
							<td>match_path: every request against a 300-route table</td>
							<td class="num">4,653,739.13 → 4,710,331.13</td>
							<td class="num red">+1.2%</td>
						</tr>
						<tr>
							<td>routes().fetch: forty requests across a 100-route API</td>
							<td class="num">187,368.69 → 197,568.69</td>
							<td class="num red">+5.4%</td>
						</tr>
					</tbody>
				</table>
				<div class="line140">
					<code>packages/router/src/match.ts:140</code>
					<span class="big-n num">+55,962</span>
					<span class="small">steps, new code · time layer: ≈</span>
				</div>
			</div>
		</section>

		<!-- numbers -->
		<section class="sec nums-sec">
			<div class="copy">
				<h2 class="display mid">holds up</h2>
			</div>
			<div class="nums">
				<div>
					<p class="display huge num">7%</p>
					<p class="small">Timing wobble: one router benchmark on one laptop, five runs, nothing changed.</p>
				</div>
				<div>
					<p class="display huge num">50<span class="of">/50</span></p>
					<p class="small">
						Planted cases caught by <code>heisenbench verify</code>: slowdowns flagged on their
						line, no-ops left alone.
					</p>
				</div>
				<div>
					<p class="display huge num">0</p>
					<p class="small">False alarms from steps, over 190 case measurements on 29 real ogygia commits.</p>
				</div>
				<div>
					<p class="display huge num">160,000</p>
					<p class="small">Programs checked against V8 in one fuzz run. Every block count has to match.</p>
				</div>
			</div>
		</section>

		<!-- layers -->
		<section class="sec layers">
			<div class="copy">
				<h2 class="display mid">layers</h2>
				<p>
					Steps miss things, so there are layers. V8 might stop optimising a function. Memory might leak. A function might go quadratic on
					a bigger input. Each layer checks for something counting alone can't see.
				</p>
				<a class="more" href="/concepts/layers">all the layers</a>
			</div>
			<ol class="list">
				{#each layers as [name, what, href], i (name)}
					<li>
						<a {href}>
							<span class="tl"><Tally n={i + 1} seed={0xabac} size="1.35rem" weight={0.085} /></span>
							<span class="nm">{name}</span>
							<span class="wt">{what}</span>
						</a>
					</li>
				{/each}
			</ol>
		</section>

		<!-- start -->
		<section class="sec">
			<div class="copy">
				<h2 class="display mid">try it</h2>
				<p>Count something. One bench file, counted, changed, compared. That is the whole loop.</p>
				<div class="ctas">
					<a class="cta primary" href="/start/getting-started">getting started</a>
					<a class="cta" href="/reference/ci">put it in ci</a>
				</div>
				<p class="said">
					The name is a nod to Heisenberg, and to the Heisenbug, the bug that changes when you look
					at it. This one is a benchmark with no uncertainty in it.
				</p>
			</div>
			<div class="viz">
				<pre class="snip"><code
						><span class="c"># one bench file, counted, changed, compared</span>
npx heisenbench run bench/rank.bench.ts --out base.json
npx heisenbench run bench/rank.bench.ts --out pr.json
npx heisenbench diff base.json pr.json --repo .</code
					></pre>
			</div>
		</section>
	</div>
</div>

<style>
	/* the sheet: ruled paper all the way down, the margin line on the left of the page column */
	.home {
		--gut: 2.75rem;
		background: repeating-linear-gradient(
			to bottom,
			transparent 0 calc(2rem - 1px),
			var(--line-blue) calc(2rem - 1px) 2rem
		);
		overflow-x: clip;
	}
	.page {
		position: relative;
		max-width: 88rem;
		margin: 0 auto;
		padding: 0 var(--pad) 2rem calc(var(--gut) + var(--pad));
	}
	.page::before {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		left: var(--gut);
		width: 3px;
		border-left: 1px solid var(--red);
		border-right: 1px solid var(--red);
		opacity: 0.45;
		pointer-events: none;
	}

	.hero {
		display: grid;
		grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
		gap: 3rem 4rem;
		align-items: center;
		padding: 4.5rem 0 6rem;
	}
	.word {
		margin: 0;
		font: 800 clamp(4.2rem, 11vw, 9.5rem) / 0.82 var(--display);
		letter-spacing: -0.025em;
		color: var(--ink);
	}
	.tag {
		margin: 1.25rem 0 0;
		font: 800 clamp(1.7rem, 3.2vw, 2.7rem) / 1 var(--display);
		letter-spacing: -0.005em;
		color: var(--ink-2);
		text-wrap: balance;
	}
	.u {
		color: var(--ink);
		text-decoration: underline;
		text-decoration-color: var(--red);
		text-decoration-thickness: 4px;
		text-underline-offset: 0.12em;
		text-decoration-skip-ink: none;
	}
	.lede {
		margin: 1.75rem 0 0;
		max-width: 36rem;
		font-size: 1.125rem;
		line-height: 1.55;
		color: var(--ink-2);
		text-wrap: pretty;
	}
	.install {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.75rem 1.25rem;
		margin-top: 2rem;
	}
	.install code {
		padding: 0.8rem 1.1rem;
		border: 1px solid var(--rule);
		background: var(--paper);
		font: 0.9375rem/1 var(--mono);
		box-shadow: none;
		user-select: all;
	}
	.dollar {
		color: var(--red-ink);
		margin-right: 0.5em;
		user-select: none;
	}
	.needs {
		font: 0.75rem/1 var(--mono);
		color: var(--ink-3);
	}
	.ctas {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		margin-top: 1.5rem;
	}
	.cta {
		padding: 0.75rem 1.1rem;
		border: 1px solid var(--rule);
		font: 500 0.875rem/1 var(--mono);
		text-decoration: none;
		color: var(--ink);
		background: var(--paper);
	}
	.cta:hover {
		background: var(--paper-2);
	}
	.cta.primary {
		background: var(--ink);
		color: var(--paper);
		box-shadow: 3px 3px 0 var(--red);
	}
	.cta.primary:hover {
		box-shadow: 4px 4px 0 var(--red);
		transform: translate(-1px, -1px);
	}
	.cmp .note {
		margin: 1.25rem 0 0;
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--ink-3);
		max-width: 46ch;
	}
	.cmp .note a,
	.small a {
		color: inherit;
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, var(--red) 55%, transparent);
		text-underline-offset: 3px;
	}

	/* a step of the story: words on the left, the proof on the right, a tally in the margin */
	.sec {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 26rem) minmax(0, 1fr);
		gap: 1.5rem 4rem;
		align-items: start;
		padding: 2.5rem 0 3.25rem;
	}
	.mid {
		font-size: clamp(2rem, 3.2vw, 3rem);
		margin: 0 0 1rem;
		max-width: 12ch;
	}
	.copy p {
		margin: 0 0 1rem;
		line-height: 1.6;
		color: var(--ink-2);
		max-width: 46ch;
	}
	code {
		font: 0.85em/1.4 var(--mono);
	}
	.snip {
		margin: 0;
		padding: 1rem 1.1rem;
		border: 1px solid var(--rule);
		background: var(--paper);
		overflow-x: auto;
		font: 0.78rem/1.7 var(--mono);
	}
	.snip code {
		font: inherit;
	}
	.snip mark {
		background: var(--red-soft);
		color: var(--red-ink);
	}
	.snip .c {
		color: var(--ink-3);
	}
	.ticks {
		list-style: none;
		margin: 0;
		padding: 0.5rem 1.25rem;
		border: 1px solid var(--rule);
		background: var(--paper);
	}
	.ticks li {
		position: relative;
		padding: 0.55rem 0 0.55rem 1.6rem;
		border-bottom: 1px solid var(--line-blue);
		color: var(--ink-2);
		font-size: 0.9375rem;
	}
	.ticks li:last-child {
		border-bottom: 0;
	}
	/* a hand tick in red */
	.ticks li::before {
		content: '';
		position: absolute;
		left: 0.1rem;
		top: 0.95rem;
		width: 0.85rem;
		height: 0.5rem;
		border-left: 2px solid var(--red);
		border-bottom: 2px solid var(--red);
		transform: rotate(-48deg) skewX(-6deg);
		border-radius: 1px;
	}
	.mini {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.8125rem;
		background: var(--paper);
	}
	.mini th {
		text-align: left;
		font: 500 0.6875rem/1 var(--mono);
		color: var(--ink-3);
		padding: 0.6rem 0.75rem 0.5rem;
		border-bottom: 1px solid var(--rule);
	}
	.mini td {
		padding: 0.6rem 0.75rem;
		border-bottom: 1px solid var(--line-blue);
		vertical-align: top;
	}
	.mini .red {
		color: var(--red-ink);
		font-weight: 600;
	}
	.small {
		margin: 0.75rem 0 0;
		font-size: 0.8125rem;
		color: var(--ink-3);
	}
	.line140 {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		margin-top: 1.75rem;
		padding: 1.25rem;
		border: 1px dashed var(--red);
		background: var(--red-soft);
	}
	.line140 code {
		color: var(--ink-2);
	}
	.big-n {
		font: 800 clamp(3rem, 6vw, 4.6rem) / 0.9 var(--display);
		color: var(--red-ink);
	}

	.nums-sec {
		grid-template-columns: 1fr;
	}
	.nums {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 2rem 2.5rem;
	}
	.nums .small {
		max-width: 30ch;
		line-height: 1.45;
	}
	.huge {
		font-size: clamp(3.4rem, 6.4vw, 6rem);
		margin: 0 0 0.5rem;
		color: var(--ink);
	}
	.of {
		font-size: 0.45em;
		color: var(--ink-3);
		margin-left: 0.05em;
	}

	.more {
		font: 500 0.8125rem/1 var(--mono);
		color: var(--ink);
		text-decoration: underline;
		text-decoration-color: var(--red);
		text-underline-offset: 4px;
	}
	.layers {
		grid-template-columns: minmax(0, 24rem) minmax(0, 1fr);
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		column-gap: 2.5rem;
		align-content: start;
	}
	.list a {
		display: grid;
		grid-template-columns: 5.6rem 1fr;
		grid-template-rows: auto auto;
		column-gap: 0.75rem;
		padding: 0.7rem 0;
		border-bottom: 1px solid var(--line-blue);
		text-decoration: none;
		color: var(--ink);
	}
	.list a:hover .nm {
		color: var(--red-ink);
	}
	.tl {
		grid-row: span 2;
		color: var(--ink);
		padding-top: 0.15rem;
		overflow: hidden;
	}
	.nm {
		font: 700 1.25rem/1.05 var(--display);
	}
	.wt {
		font-size: 0.8125rem;
		color: var(--ink-3);
	}
	.copy .said {
		margin-top: 2.5rem;
		font: 700 clamp(1.3rem, 2vw, 1.7rem) / 1.1 var(--display);
		color: var(--ink);
		max-width: 24ch;
	}

	@media (max-width: 1100px) {
		.hero,
		.sec,
		.layers {
			grid-template-columns: minmax(0, 1fr);
		}
		.nums {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.mid {
			max-width: 20ch;
		}
	}
	@media (max-width: 900px) {
		.home {
			--gut: 1.5rem;
		}
		.hero {
			padding: 2.5rem 0 3.5rem;
		}
		.sec {
			padding: 2.5rem 0 3rem;
		}
	}
	@media (max-width: 620px) {
		.nums,
		.list {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
