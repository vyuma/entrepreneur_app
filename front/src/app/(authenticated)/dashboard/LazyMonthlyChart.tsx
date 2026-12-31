"use client";

import dynamic from "next/dynamic";

// グラフのライブラリが大きいので、ページ本体を表示したあとに読み込む
const LazyMonthlyChart = dynamic(() => import("./MonthlyChart"), {
  ssr: false,
  loading: () => <div className="h-48 w-full" />,
});

export default LazyMonthlyChart;
