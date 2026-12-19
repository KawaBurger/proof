# Proof · 灵感印务所

**用自然语言做网页，用真实操作验收。**

Proof 是一个面向非开发者的 AI 网页应用工作台。描述你的想法，助手会生成可交互的 React 应用。你可以先选设计稿，也可以直接在生成的网页上点选元素，告诉助手怎么改。

[在线试用点单页](https://proof.kawaburger.cn/) · [观看 90 秒演示](https://proof.kawaburger.cn/demo/proof-tour.mp4) · [本地运行](code/README.md)

![Proof 工作台中的对话、咖啡点单页和验收单](code/media/workbench.png)

## 怎么知道它真的能用？

> 给咖啡摊做一个点单页，满 50 元减 5 元。

在这个例子里，Proof 会在独立浏览器里点一杯 26 元的拿铁，再加一杯 24 元的美式，最后移除美式。应付金额应该是 **26 → 45 → 26 元**。

点开验收单里的任一步，就能对照操作前后的截图、录像和判定理由。发现明确故障时，助手会尝试修复，再按原条件验收。确认满意后，就可以发布并分享这一版。

[产品文档](docs/product.md) · [技术架构](docs/architecture.md) · [Roadmap](docs/roadmap.md)
