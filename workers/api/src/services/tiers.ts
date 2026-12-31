// ランク（ティア）の定義。フロントの lib/tiers.ts の POINTS_LADDER と必ず一致させること。

const POINTS_LADDER: [number, string][] = [
	[0, "entry"],
	[100, "nuestar"],
	[200, "bronze"],
	[300, "silver"],
	[400, "gold"],
	[500, "ruby"],
	[600, "sapphire"],
	[700, "diamond"],
	[800, "rainbow"],
	[900, "rainbowPrismatic"],
	[1000, "prismatic"],
	// PRISMATIC の先。到達間隔を広げた長期のやり込み枠
	[1200, "supernova"],
	[1600, "nebula"],
	[2100, "aurora"],
	[2700, "eclipse"],
	[3500, "quasar"],
	[5000, "singularity"],
];

export const isTier = (name: string): boolean => POINTS_LADDER.some(([, n]) => n === name);
export const unlockedTiers = (total: number): string[] => POINTS_LADDER.filter(([t]) => total >= t).map(([, n]) => n);
export const currentTier = (total: number): string => unlockedTiers(total).at(-1) ?? POINTS_LADDER[0][1];

/** 実際に表示するティア。未設定・未到達の色なら現在ランクにする */
export const displayTier = (preference: string | null, total: number): string =>
	preference && unlockedTiers(total).includes(preference) ? preference : currentTier(total);
