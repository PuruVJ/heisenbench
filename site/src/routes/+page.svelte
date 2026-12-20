<script lang="ts">
	/**
	 * The home page, as one ledger sheet: ruled blocks edge to edge, a mono label on each. Every
	 * number on it comes from a real run, and the label or the line under it says which.
	 */
	import Tally from '#lib/ledger/Tally.svelte';
	import Ledger from '#lib/home/Ledger.svelte' with { wake: 'visible' };
	import { version } from '#lib/version.ts';

	const title = 'heisenbench: a benchmark that gives the same number every time';
	const description =
		'Heisenbench counts the work your JavaScript and TypeScript functions do, line by line, instead of timing them. Same code, same input, same count, on any machine.';

	const layers = [
		['steps', 'how much work each function and line does', '/cli/run'],
		['engine health', 'whether v8 gave up optimising something', '/cli/layers#heisenbench-health'],
		['time', 'how long it really takes, pr and main taking turns', '/cli/layers#heisenbench-time'],
		['real bytes', 'what v8 really allocates', '/cli/run#measure-time-bytes-and-leaks'],
		['leaks', 'memory that grows every call, and who holds it', '/cli/run#measure-time-bytes-and-leaks'],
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

<!-- the hero: what it is on the left, the ledger on the right -->
<section class="sheet hero">
	<div class="b intro">
		<p class="lbl">
			<span><span class="n">01</span>heisenbench · a benchmark for js and ts</span>
			<span>v{version}</span>
		</p>
		<h1 class="display big">a benchmark that gives the same number every time</h1>
		<p class="lede">
			Timing a function gives you a different answer every run. Heisenbench counts the work
			instead: every step, allocation and call, and which line it happened on. If the code
			doesn't change, the count doesn't either, on any machine. So you can see exactly which line
			got slower, even by 1%.
		</p>
		<div class="install">
			<code><span class="dollar">$</span> npm i -D heisenbench</code>
			<span class="needs">needs node 26.4+</span>
		</div>
		<div class="ctas">
			<a class="cta primary" href="/start/getting-started">get started</a>
			<a class="cta" href="/start/introduction">why count instead of time?</a>
		</div>
	</div>
	<div class="b ledger-b">
		<p class="lbl">
			<span><span class="n">02</span>bench/rank.bench.ts · rank: twenty rows</span>
			<span>real count</span>
		</p>
		<Ledger />
		<p class="note">
			897 is the real count of the case in <a href="/start/getting-started">getting started</a>.
			The time column is a smudge on purpose. On one laptop, with nothing changed, one of ogygia's
			router benchmarks took anywhere from 1.13 to 1.21 ms.
		</p>
	</div>
</section>

<!-- how: three blocks -->
<section class="sheet how">
	<div class="b">
		<p class="lbl"><span><span class="n">03</span>it counts</span></p>
		<h2 class="display mid">every function counts its own work</h2>
		<p>
			Your code gets rewritten so each block adds its price to a counter when it runs. Nothing
			moves to a new line, so the count lands on your real line.
		</p>
		<pre class="snip"><code
				>for (const t of row.tags) {'{'}<mark>$a$s[0]>$a$R.cap&&$a$R.over();$a$c[2]++,$a$s[0]+=7;</mark>
  s += t.length;
{'}'}</code
			></pre>
	</div>
	<div class="b">
		<p class="lbl"><span><span class="n">04</span>it holds things still</span></p>
		<h2 class="display mid">nothing outside your code can move it</h2>
		<ul class="ticks">
			<li>the clock starts at 2024-01-01 and moves 1 ms per read</li>
			<li>random numbers come from one seed, <code>0xabac</code></li>
			<li>timers run on a fake loop, in order</li>
			<li>file reads get recorded once and played back</li>
			<li>every run starts with fresh modules</li>
		</ul>
	</div>
	<div class="b">
		<p class="lbl"><span><span class="n">05</span>it names the line</span></p>
		<h2 class="display mid">and tells you which line did it</h2>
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
<section class="sheet story">
	<div class="b">
		<p class="lbl"><span><span class="n">06</span>a real one · ogygia's router</span></p>
		<h2 class="display mid">three lines a timer would never have caught</h2>
		<p>
			I planted a slowdown in <code>match_one</code>, which ogygia's router calls for every route
			until one matches. Heisenbench only ran the 2 bench files (out of 11) that reach it.
		</p>
		<p>
			It put 55,962 of the 56,592 extra steps on line 140, the new loop. The timer, measuring the
			same two versions in the same job, called it a tie. The case only grew 1.1%, and its timings
			wobble by 7% on their own.
		</p>
	</div>
	<div class="b">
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
<section class="sheet nums">
	<div class="b">
		<p class="lbl"><span>timing wobble</span></p>
		<p class="display huge num">7%</p>
		<p class="small">One router benchmark on one laptop, five runs, nothing changed.</p>
	</div>
	<div class="b">
		<p class="lbl"><span>planted cases caught</span></p>
		<p class="display huge num">50<span class="of">/50</span></p>
		<p class="small"><code>heisenbench verify</code>: slowdowns flagged on their line, no-ops left alone.</p>
	</div>
	<div class="b">
		<p class="lbl"><span>false alarms</span></p>
		<p class="display huge num">0</p>
		<p class="small">From steps, over 190 case measurements on 29 real ogygia commits.</p>
	</div>
	<div class="b">
		<p class="lbl"><span>programs checked against v8</span></p>
		<p class="display huge num">160,000</p>
		<p class="small">In one fuzz run. Every block count has to match V8's own.</p>
	</div>
</section>

<!-- layers -->
<section class="sheet layers">
	<div class="b head">
		<p class="lbl"><span><span class="n">07</span>past the count</span></p>
		<h2 class="display mid">steps miss things, so there are layers</h2>
		<p>
			V8 might stop optimising a function. Memory might leak. A function might go quadratic on a
			bigger input. Each layer checks for something counting alone can't see.
		</p>
		<a class="more" href="/concepts/layers">all the layers</a>
	</div>
	<ol class="b list">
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
<section class="sheet start">
	<div class="b">
		<p class="lbl"><span><span class="n">08</span>try it</span></p>
		<h2 class="display mid">count something</h2>
		<pre class="snip"><code
				><span class="c"># one bench file, counted, changed, compared</span>
npx heisenbench run bench/rank.bench.ts --out base.json
npx heisenbench run bench/rank.bench.ts --out pr.json
npx heisenbench diff base.json pr.json --repo .</code
			></pre>
		<div class="ctas">
			<a class="cta primary" href="/start/getting-started">getting started</a>
			<a class="cta" href="/reference/ci">put it in ci</a>
		</div>
	</div>
	<div class="b name">
		<p class="lbl"><span>the name</span></p>
		<p class="said">
			It's a nod to Heisenberg, and to the Heisenbug, the bug that changes when you look at it. This
			one is a benchmark with no uncertainty in it.
		</p>
	</div>
</section>

<style>
	.hero {
		grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
		min-height: calc(100svh - var(--top-h) - 1px);
	}
	.intro {
		display: flex;
		flex-direction: column;
		/* faint graph paper behind the headline */
		background:
			linear-gradient(var(--line-blue) 1px, transparent 1px) 0 0 / 100% 28px,
			linear-gradient(90deg, var(--line-blue) 1px, transparent 1px) 0 0 / 28px 100%,
			var(--paper);
	}
	.big {
		font-size: clamp(3.4rem, 8.4vw, 8.6rem);
		margin-top: auto;
		padding-top: 2rem;
		max-width: 11ch;
	}
	.lede {
		margin: 2.75rem 0 0;
		max-width: 38rem;
		font-size: 1.1875rem;
		line-height: 1.5;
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
		background: var(--paper-2);
		font: 0.9375rem/1 var(--mono);
		box-shadow: 4px 4px 0 var(--hair);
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

	.ledger-b {
		display: flex;
		flex-direction: column;
	}
	.ledger-b .note {
		margin: 1.5rem 0 0;
		padding-top: 1rem;
		border-top: 1px solid var(--hair);
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--ink-3);
		max-width: 44ch;
	}
	.ledger-b .note a,
	.small a,
	.b p a {
		color: inherit;
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, var(--red) 55%, transparent);
		text-underline-offset: 3px;
	}

	.how {
		grid-template-columns: repeat(3, minmax(0, 1fr));
	}
	.mid {
		font-size: clamp(1.9rem, 2.8vw, 2.6rem);
		margin-bottom: 1rem;
		max-width: 16ch;
	}
	:where(.b > p:not(.lbl)) {
		margin: 0 0 1rem;
		line-height: 1.55;
		color: var(--ink-2);
		max-width: 46ch;
	}
	:where(.b) code {
		font: 0.85em/1.4 var(--mono);
	}
	.snip {
		margin: 1.25rem 0 0;
		padding: 1rem 1.1rem;
		border: 1px solid var(--rule);
		background: var(--paper-2);
		box-shadow: 4px 4px 0 var(--hair);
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
		padding: 0;
	}
	.ticks li {
		position: relative;
		padding: 0.55rem 0 0.55rem 1.6rem;
		border-bottom: 1px solid var(--line-blue);
		color: var(--ink-2);
		font-size: 0.9375rem;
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
	}
	.mini th {
		text-align: left;
		font: 500 0.6875rem/1 var(--mono);
		color: var(--ink-3);
		padding: 0 0.5rem 0.5rem 0;
		border-bottom: 1px solid var(--rule);
	}
	.mini td {
		padding: 0.6rem 0.5rem 0.6rem 0;
		border-bottom: 1px solid var(--line-blue);
		vertical-align: top;
	}
	.mini td:last-child,
	.mini th:last-child {
		padding-right: 0;
	}
	.mini .red {
		color: var(--red-ink);
		font-weight: 600;
	}
	.mini.wide td:first-child {
		max-width: 22ch;
	}
	.small {
		margin-top: 0.75rem;
		font-size: 0.8125rem;
		color: var(--ink-3);
	}

	.story {
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	}
	.line140 {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		margin-top: 2rem;
		padding: 1.25rem;
		border: 1px dashed var(--red);
		background: var(--red-soft);
	}
	.line140 code {
		color: var(--ink-2);
	}
	.big-n {
		font: 800 clamp(3rem, 6vw, 4.6rem)/0.9 var(--display);
		color: var(--red-ink);
	}

	.nums {
		grid-template-columns: repeat(4, minmax(0, 1fr));
	}
	.huge {
		font-size: clamp(3.4rem, 6.4vw, 6rem);
		margin: 0.5rem 0 0.75rem;
		color: var(--ink);
	}
	.of {
		font-size: 0.45em;
		color: var(--ink-3);
		margin-left: 0.05em;
	}

	.layers {
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr);
	}
	.more {
		font: 500 0.8125rem/1 var(--mono);
		color: var(--ink);
		text-decoration: underline;
		text-decoration-color: var(--red);
		text-underline-offset: 4px;
	}
	.list {
		list-style: none;
		margin: 0;
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		column-gap: 2rem;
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

	.start {
		grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
	}
	.name {
		display: flex;
		flex-direction: column;
		justify-content: space-between;
	}
	.said {
		font: 700 clamp(1.6rem, 2.4vw, 2.2rem)/1.05 var(--display);
		color: var(--ink);
		max-width: 22ch;
		margin-top: auto;
	}

	@media (max-width: 1100px) {
		.how {
			grid-template-columns: 1fr;
		}
		.nums {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.layers,
		.story,
		.start {
			grid-template-columns: 1fr;
		}
	}
	@media (max-width: 900px) {
		.hero {
			grid-template-columns: 1fr;
			min-height: 0;
		}
		.big {
			font-size: clamp(3rem, 15vw, 5rem);
			padding-top: 1rem;
		}
		.lede {
			font-size: 1.0625rem;
		}
	}
	@media (max-width: 620px) {
		.nums {
			grid-template-columns: 1fr;
		}
		.list {
			grid-template-columns: 1fr;
		}
	}
</style>
