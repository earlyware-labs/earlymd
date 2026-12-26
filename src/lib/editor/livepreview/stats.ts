// 装飾の計算回数（テスト用。IME 変換中に計算し直していないこと、変わったブロックだけ作り直していることを確かめる）
// - inline：インライン装飾の計算（見えている範囲の計算 1 回で 1）
// - block：ブロック装飾の作り直し（構文木をたどった回数）
// - blockDecorate：ブロック装飾の装飾関数を呼んだ回数（作り直したブロックの数）
// - blockVisited：ブロック装飾の作り直しでたどった構文木のノードの数（変わった範囲だけをたどっていることを確かめる。F1）
export const buildStats = { inline: 0, block: 0, blockDecorate: 0, blockVisited: 0 };
