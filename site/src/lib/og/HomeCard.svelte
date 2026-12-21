<script lang="ts">
	/**
	 * The home page's share card: the name as large as the sheet takes, the tagline with "work"
	 * underlined in ledger red, and the install line, on the same ruled paper as the doc cards.
	 */
	import Mark from './Mark.svelte';
</script>

<div class="card">
	<div class="margin"></div>
	<div class="top">
		<span class="kind">a benchmark for javascript and typescript</span>
		<span class="where">heisenbench.puruvj.dev</span>
	</div>
	<div class="body">
		<div class="word">heisenbench</div>
		<div class="tag">
			<span>count the</span>
			<span class="u">work</span>
			<span>, not the clock.</span>
		</div>
	</div>
	<div class="foot">
		<div class="install">
			<span class="dollar">$</span>
			<span>npm i -D heisenbench</span>
		</div>
		<div class="same">
			<Mark size={40} name={false} />
			<span class="say">same code, same count, on any machine</span>
		</div>
	</div>
</div>

<style>
	.card {
		display: flex;
		flex-direction: column;
		position: relative;
		box-sizing: border-box;
		width: 1200px;
		height: 630px;
		padding: 52px 72px 52px 128px;
		background-color: #f2eee3;
		background-image: linear-gradient(rgba(38, 78, 168, 0.16) 2px, transparent 2px);
		background-size: 100% 42px;
		color: #16181d;
	}
	.margin {
		position: absolute;
		top: 0;
		bottom: 0;
		left: 92px;
		width: 3px;
		background-color: #b8321c;
	}
	.top {
		display: flex;
		justify-content: space-between;
		font-family: 'JetBrains Mono';
		font-size: 24px;
	}
	.kind {
		color: #a42b17;
	}
	.where {
		color: #5b5e66;
	}
	.body {
		display: flex;
		flex-direction: column;
		justify-content: center;
		flex-grow: 1;
	}
	.word {
		font-family: 'Archivo';
		font-weight: 800;
		font-size: 210px;
		line-height: 0.85;
		letter-spacing: -0.025em;
		color: #16181d;
	}
	.tag {
		display: flex;
		margin-top: 34px;
		font-family: 'Archivo';
		font-weight: 800;
		font-size: 76px;
		line-height: 1;
		color: #43464e;
	}
	.u {
		margin-left: 12px;
		padding-bottom: 2px;
		color: #16181d;
		border-bottom: 7px solid #b8321c;
	}
	.foot {
		display: flex;
		justify-content: space-between;
		align-items: center;
	}
	.install {
		display: flex;
		padding: 14px 22px;
		font-family: 'JetBrains Mono';
		font-size: 28px;
		background-color: #e8e3d4;
		border: 2px solid #16181d;
		box-shadow: 6px 6px 0 rgba(22, 24, 29, 0.13);
	}
	.dollar {
		margin-right: 16px;
		color: #b8321c;
	}
	.same {
		display: flex;
		align-items: center;
		margin-left: 28px;
	}
	.say {
		margin-left: 14px;
		font-family: 'JetBrains Mono';
		font-size: 22px;
		color: #5b5e66;
	}
</style>
