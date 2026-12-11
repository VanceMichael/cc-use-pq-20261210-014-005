# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 局部暂停、返工与跨展台交接

独立复检发现某块底件不适合展出、而另有装饰沿 `under` 支撑链依赖它时，不再整套装撤下、也不关闭无关展区。`impactScope(plan, targets, rooms?)` 沿支撑反向边求依赖闭包：被扣留底件与其全部（含传递）依赖件构成暂停范围，其余部件与不相交展区保持原资格；`withRooms` 可再按展区矩形标出受影响房间。

`suspend RECEIPT NOTES OUTPUT [META_JSON_OR_PATH]` 把当时的 KRC1 凭据、复检单全集、扣留依据和重算的影响闭包封成局部暂停决定凭据（`RSD1`，带 SHA-256 尾摘要）。元数据可给 `decisionId、date、issuedBy、origin、reason、targets、rooms`；省略时取复检报告中所有带扣留单的部件，编号与日期按内容/当天派生。`verify-decision DECISION`（别名 `read-decision`）仅凭该文件离线回读当时的决定、范围与依据，返工之后旧决定仍可复现且防篡改。

返工更换的部件可以沿用旧编号（如仍是 `A/1`），但新层文件有新的字节摘要与部件行摘要，每次实际变化用唯一 `changeId`（同日期批次）命名。`send-rework DESCRIPTOR OUTPUT`（别名 `rework-send`）读取描述文件：`decision` 指向 RSD1；`changes` 列出每次变化（`changeId、date、layer、piece、serial、claimedEdition、file`，可选 `beforeFingerprint`）；`rounds` 列出返工轮次（`roundId、changeId、participant、actions` 与 `notes`，动作/单据可用内联或 `actionsFile/notesFile`）；`materials` 是同期收到的候选新资料清单（可包含大批与返工无关的展件）。生成的返工交接包（`RWH1`）只把触及暂停闭包的层原件打成范围增量箱（SKL1），并封存 RSD1 与返工轮次；导出时即复算状态，轮次必须有被换部件在新摘要上的已接受放置/复检锚点，复检单必须属于该轮次与变化，否则拒发。

`receive-rework FILE [STATION]`（别名 `rework-receive`）在另一展台仅凭包内字节离线复算，返回每件的 `state`（`cleared` 沿用原合格结论 / `restored` 已在新实际变化上重新确认 / `pending` 仍须复检）、`eligible`、`pending` 以及每条合格依据所属的 `changeId/roundId/noteId`。例如“底件撤下、只恢复其中一件装饰”时，报告中该装饰为 `restored`，新底件与另一件未在新底件上重新确认的装饰仍为 `pending`，无关支撑链保持 `cleared`。指定 `STATION` 时还会核对接收点；任何分节或整体摘要被改动都会报错。

`rework-delta DECISION MATERIALS_LIST OUTPUT` 单独生成随本次影响范围变化的新增资料箱：候选清单中只有承载闭包内部件的层文件会被选入，与返工无关的新增展件（无论多少批、多大）都不进箱，因此返工交接的传输体积不随这批展件增长。库接口对应 `src/desk/rework-scope.ts`（`impactScope/dependencyClosure/reworkTasks` 的范围与工单计算）、`src/desk/rework-state.ts`（`prepareChanges/evaluateReworkState` 的变化身份与状态复算）、`src/archive/rework-decision.ts`（`issueSuspensionDecision/openSuspensionDecision`）与 `src/archive/rework-handover.ts`（`selectScopeMaterials/buildReworkDelta/exportReworkHandover/openReworkHandover`）；`src/desk/rework.ts`、`src/archive/rework-copy.ts`、`src/archive/rework-show.ts` 是同名能力的别名门面。`npm run rework` 会编译并运行 `examples/rework-scenario.ts`，完整演示上述“学校复检扣留底件 → 局部暂停 → 同编号换底 → 只恢复一件装饰 → 另一展台离线接收 → 大批无关展件不增大交接”的流程；`tests/rework-handover.test.ts` 覆盖全部断言。
