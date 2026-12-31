// 作業時間メッセージの解析と、記録に対する応援メッセージ。

/** 1回に記録できる上限（12時間） */
export const MAX_MINUTES = 720;

const KANJI: Record<string, string> = {
	一: "1", 二: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9", 十: "10",
};

/** テキストから時間・分を抽出して合計分数を返す（0 なら抽出失敗） */
export function parseMinutes(raw: string): number {
	const text = raw
		.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/：/g, ":")
		.replace(/[一二三四五六七八九十]/g, (c) => KANJI[c]);

	let total = 0;
	const spans: [number, number][] = [];
	const consumed = (i: number) => spans.some(([s, e]) => s <= i && i < e);

	// 「H:MM」は時刻（13:00 に集合 など）と区別できないため意図的に解釈しない
	for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*時間\s*(半)?/g)) {
		total += Math.trunc(Number(m[1]) * 60) + (m[2] ? 30 : 0);
		spans.push([m.index, m.index + m[0].length]);
	}
	// 数字なしの「半時間」
	for (const m of text.matchAll(/半\s*時間/g)) if (!consumed(m.index)) total += 30;
	for (const m of text.matchAll(/(\d+)\s*分/g)) if (!consumed(m.index)) total += Number(m[1]);
	return Math.min(total, MAX_MINUTES);
}

const PRAISE: [number, string[]][] = [
	[480, ["とんでもない集中力です…！しっかり休んでくださいね🛌", "8時間超え、 お疲れさまでした！"]],
	[300, ["5時間以上！打ち込んでますね！休憩も忘れずに！"]],
	[180, ["3時間集中、がんばりました！", "この調子です！"]],
	[120, ["2時間しっかり確保できましたね", "いい流れです!"]],
	[60, ["1時間しっかり集中できましたね", "着実に積み上がりを感じられますね"]],
	[30, ["積み重ねが将来に効いてきます！", "30分の集中が未来を作ります！"]],
	[0, ["短い時間から始めるのはやる気を出すスパイスです!"]],
];

export function praiseFor(minutes: number): string {
	const messages = (PRAISE.find(([t]) => minutes >= t) ?? PRAISE[PRAISE.length - 1])[1];
	return messages[Math.floor(Math.random() * messages.length)];
}

export function formatDuration(minutes: number): string {
	const h = Math.floor(minutes / 60);
	const m = minutes % 60;
	if (h && m) return `${h}時間${m}分`;
	return h ? `${h}時間` : `${m}分`;
}
