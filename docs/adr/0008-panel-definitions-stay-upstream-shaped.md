# ADR 0008: 面板定義維持 upstream 的形狀，只統一面板可用性

日期:2026-12-17
狀態:已採納

## 背景

一個面板的定義散在多處:`workspace.ts` 的 `BlockType`、`BLOCK_META` 與預設版面,`App.tsx` 主視窗的 `BlockBody` 與彈出視窗的 `PopoutView` 兩個 switch,面板庫的圖示表與預覽,以及 `broker-capabilities.ts` 的可用性。架構審查曾提議做成「每個面板一筆」的面板 registry,兩個視窗共用,`workspace.ts` 只留 schema、遷移與保存。

這個 fork 持續合併 `Sinotrade/shioaji-pro-app`。`App.tsx` 與 `workspace.ts` 是 upstream 改得最頻繁的檔案(`App.tsx` 至今 upstream 有 160 多個 commit),upstream 每新增一個面板就會改上面這幾處。

## 決策

- **不做完整的面板 registry**:`BLOCK_META`、預設版面與兩個 render switch 留在原檔案、維持 upstream 的形狀。git 合併跟不到搬到別的檔案的程式碼,搬家會讓之後每次 upstream 調整面板都在這裡衝突,得到的好處(新增面板少改幾個檔案)不值得。
- **只統一面板可用性**:主視窗與彈出視窗不一致的風險集中在「面板現在能不能顯示」。這部分抽成 `src/lib/panel-gate.ts` 的 `panelGate()`,兩個視窗用同一套判斷、同一個順序,並以表格測試涵蓋。
- 面板庫「能不能加入」只看券商能力,仍用 `broker-capabilities.ts` 的 `panelUnavailable()`。

## 影響

- 新增面板仍要改多個檔案(與 upstream 相同的做法)。
- 之後的架構審查不必再提「面板定義搬出 `App.tsx`／`workspace.ts`」;除非這個 fork 不再合併 upstream,才值得重新評估。
