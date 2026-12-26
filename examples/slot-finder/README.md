# 空档助手

在单日工作时间里找到能开会的完整空档。离线运行，无第三方依赖。进入本目录后用 Node.js 运行下面的例子。

```sh
node --input-type=module -e "import {findFreeSlots} from './slots.mjs'; console.table(findFreeSlots({start:'09:00',end:'12:00'},[{start:'09:30',end:'10:15'},{start:'10:00',end:'11:00'}]))"
```

示例会得到 09:00–09:30 和 11:00–12:00 两段。第三个参数可传 `{ minDurationMinutes: 45 }`，此时只保留第二段。

时间采用 24 小时制 HH:mm。区间含起点、不含终点，24:00 仅可作终点。默认最短 30 分钟，填 0 仍会剔除零长度空档。格式和类型错误抛 TypeError，数值越界和倒置区间抛 RangeError。不处理跨日、时区和重复日程。

## 复验

```sh
node --test architecture.test.mjs oracle.test.mjs
```

- `slots.mjs` 由 OpenCode 开发成员提供。
- `architecture.test.mjs` 使用 Codex 架构成员在开发交付前提交的用例。
- `oracle.test.mjs` 使用固定种子的逐分钟标记法做独立对照，不复用被测函数的排序和合并逻辑。
