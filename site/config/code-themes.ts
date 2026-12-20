/**
 * The two code themes: ink on ledger paper, chalk under the lamp. Almost everything is ink. Keywords
 * take the ledger red, strings a faded blue-black, comments the quiet grey, so a block reads like a
 * page someone wrote out by hand and underlined.
 */
type Palette = {
	bg: string;
	fg: string;
	quiet: string;
	red: string;
	blue: string;
	num: string;
	fn: string;
};

function theme(name: string, type: 'light' | 'dark', p: Palette) {
	return {
		name,
		type,
		colors: { 'editor.background': p.bg, 'editor.foreground': p.fg },
		tokenColors: [
			{ settings: { foreground: p.fg } },
			{ scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: p.quiet } },
			{
				scope: [
					'keyword',
					'storage',
					'storage.type',
					'storage.modifier',
					'keyword.control',
					'keyword.operator.new',
					'keyword.operator.expression',
					'variable.language'
				],
				settings: { foreground: p.red }
			},
			{
				scope: ['string', 'string.template', 'punctuation.definition.string', 'markup.inline.raw'],
				settings: { foreground: p.blue }
			},
			{
				scope: ['constant.numeric', 'constant.language', 'support.constant'],
				settings: { foreground: p.num }
			},
			{
				scope: [
					'entity.name.function',
					'support.function',
					'meta.function-call entity.name.function'
				],
				settings: { foreground: p.fn, fontStyle: 'bold' }
			},
			{
				scope: ['entity.name.type', 'support.type', 'entity.name.class'],
				settings: { foreground: p.fn }
			},
			{
				scope: ['punctuation', 'meta.brace', 'keyword.operator'],
				settings: { foreground: p.quiet }
			},
			{
				scope: ['markup.heading', 'entity.name.section'],
				settings: { foreground: p.red, fontStyle: 'bold' }
			},
			{ scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
			{ scope: ['markup.inserted'], settings: { foreground: p.blue } },
			{ scope: ['markup.deleted'], settings: { foreground: p.red } },
			{ scope: ['variable.parameter', 'variable.other.readwrite'], settings: { foreground: p.fg } }
		]
	};
}

export const ledgerDay = theme('ledger-day', 'light', {
	bg: '#e8e3d4',
	fg: '#16181d',
	quiet: '#5b5e66',
	red: '#a42b17',
	blue: '#24427a',
	num: '#7a3b12',
	fn: '#16181d'
});

export const ledgerNight = theme('ledger-night', 'dark', {
	bg: '#171a1f',
	fg: '#ece6d6',
	quiet: '#9a9485',
	red: '#ff8a70',
	blue: '#9fb8ec',
	num: '#f0b57a',
	fn: '#ece6d6'
});
