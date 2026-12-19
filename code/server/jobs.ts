import { withRunBudget, BudgetError } from './budget.js';
import type { QwenRegion } from './config.js';
import { mediaJob, type MediaApi } from './images/service.js';
import { materialize, type ImageStore } from './images/store.js';
import { replaceSingleAsset, withSelection } from './inspect.js';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { Generator } from './agent/generate.js';
import { GenerationError, type UsageRecord } from './agent/provider.js';
import type { artifacts } from './artifacts.js';
import type { snapshots } from './snapshots.js';
import { shopChecks } from './acceptance/checks.js';
import type { EvidenceStore } from './acceptance/evidence.js';
import { review, type Acceptance } from './acceptance/review.js';
import { visualMode } from './acceptance/visual.js';
import { processImage } from './images/codec.js';
import type { Check } from './acceptance/types.js';
import {
  addCandidate,
  appendProgress,
  completeReview,
  failRun,
  finishAnswer,
  finishBuild,
  freezeChecks,
  heartbeat,
  pauseRun,
  readRunContext,
  recordAttempt,
  recordUsage,
  recoverStaleRuns,
} from './db/index.js';
import { BuildError, buildApp } from './executor/index.js';

type Kind = 'coffee' | 'coffee-repair' | 'generate';
type Result = Awaited<ReturnType<Generator>>;

// Both demonstration fixtures are server-owned. The fault is part of the
// input program, never in the judge. Repair must change the actual source.
export async function coffeeFiles(fault = false) {
  const [app, css] = await Promise.all([
    readFile('fixtures/coffee/App.tsx', 'utf8'),
    readFile('fixtures/coffee/style.css', 'utf8'),
  ]);
  const source = fault
    ? app
        .replace(
          'const discount = subtotal >= 50 ? 5 : 0;',
          'const [wasEligible, setWasEligible] = useState(false);\n  const discount = subtotal >= 50 || wasEligible ? 5 : 0;',
        )
        .replace(
          'setQuantities(order =>',
          'if (subtotal >= 50) setWasEligible(true);\n    setQuantities(order =>',
        )
    : app;
  return { 'src/App.tsx': source, 'src/style.css': css };
}

export function createJobs(
  pool: Pool,
  store: ReturnType<typeof artifacts>,
  sources: ReturnType<typeof snapshots>,
  compile = buildApp,
  generate?: Generator,
  acceptance?: { engine: Acceptance; evidence: EvidenceStore },
  images?: { api: MediaApi; store: ImageStore; qwenRegion?: QwenRegion },
  metered = false,
) {
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const recovery = setInterval(() => {
    recoverStaleRuns(pool).catch(() => console.error('任务恢复检查失败。'));
  }, 15000);
  recovery.unref();

  async function run(id: string, controller: AbortController, kind: Kind) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12 * 60_000)]);
    const pulse = setInterval(async () => {
      try {
        if (!(await heartbeat(pool, id))) controller.abort();
      } catch {
        controller.abort();
      }
    }, 5000);
    const progress = async (line: string) => {
      signal.throwIfAborted();
      if (!(await appendProgress(pool, id, line))) {
        controller.abort();
        signal.throwIfAborted();
      }
    };
    const usage = (record: UsageRecord) => recordUsage(pool, id, record);
    const ctx = { signal, usage };
    let lastCandidate: string | undefined;
    try {
      const template = kind !== 'generate';
      const brief = await readRunContext(pool, id);
      const { base, metadata: meta, projectId } = brief;
      const history = meta.action ? brief.history.slice(0, -1) : brief.history;
      const request =
        withSelection(brief.prompt, meta) + (meta.feedback ? '\n用户选稿补充：' + meta.feedback : '');
      const media =
        !template && images
          ? mediaJob({ ...ctx, id, projectId, pool, ...images, meta, prompt: request, progress })
          : undefined;
      const compileProject: typeof buildApp = async (options) => {
        const result = await compile(options);
        return images ? materialize(result, pool, projectId, images.store) : result;
      };
      // Legacy T03 builds are the sole exception without a source snapshot.
      const initial =
        template || !base
          ? {}
          : base.snapshotDigest
            ? await sources.read(base.snapshotDigest)
            : await coffeeFiles();
      let checks: Check[] | undefined;
      // Follow the selected version's verified contract, not the last trial:
      // its checks may have failed, or belong to another history branch.
      let priorChecks: Check[] | undefined;
      if (acceptance && base && brief.baseVersionId) {
        const { rows } = await pool.query<{ checks: Check[] }>(
          `SELECT r.frozen_checks AS checks FROM accepted_versions v
             JOIN builds b ON b.project_id=v.project_id AND b.id=v.build_id
             JOIN runs r ON r.project_id=b.project_id AND r.id=b.run_id
             WHERE v.project_id=$1 AND v.id=$2 AND v.build_id=$3`,
          [projectId, brief.baseVersionId, base.id],
        );
        if (rows[0]?.checks?.length) priorChecks = rows[0].checks;
      }
      if (acceptance) {
        if (template) checks = shopChecks();
        else if (meta.checks?.length) checks = meta.checks;
        else if (meta.selection?.replaceImage && priorChecks) checks = priorChecks;
        else {
          if (!acceptance.engine.plan) throw new GenerationError('请先配置 DeepSeek 密钥。');
          await progress(
            brief.answer ? '已收到补充信息，正在核对需求。' : '正在梳理需求和可以实际检查的结果。',
          );
          const plan = await acceptance.engine.plan({ ...brief, prompt: request, initial, priorChecks }, ctx);
          signal.throwIfAborted();
          if (plan.kind === 'question') return await pauseRun(pool, id, plan.text, plan.choices);
          if (plan.kind === 'answer') return await finishAnswer(pool, id, plan.text);
          checks = plan.checks;
        }
        if (media && !base && (await media.design(checks))) return;
        await freezeChecks(pool, id, checks);
      }
      const prompt = template
        ? '制作咖啡点单页，燕麦拿铁26元、冰美式24元、抹茶拿铁28元，按当前订单总价满50元减5元，移除商品时重新计算。'
        : request;
      let result: Result;
      let selectedDesign: Buffer | undefined;
      if (meta.action) {
        if (!acceptance || !base?.snapshotDigest || !meta.reviewDigest || !meta.checks?.length)
          throw new GenerationError('当前稿缺少验收所需的文件或条件。');
        await progress(
          meta.action === 'recheck'
            ? '正在用原稿和原来的验收条件重新检查，不修改内容。'
            : '正在复查原稿。操作受阻时会重新定位控件，判定异常时会复核原有证据，确认应用有问题才改稿。',
        );
        if (meta.reviewDesign && images)
          selectedDesign = await images.store.read(meta.reviewDesign).catch(() => undefined);
        result = {
          files: initial,
          output: { digest: meta.reviewDigest, html: await store.read(meta.reviewDigest) },
          summary: '复用当前稿，重新录制验收过程。',
        };
      } else if (template) {
        const files = await coffeeFiles(kind === 'coffee-repair');
        await progress(
          kind === 'coffee-repair'
            ? '正在构建带满减故障的练习稿，稍后会真实操作并修复。'
            : '已准备好周末咖啡摊示例，正在断网构建。',
        );
        result = { files, output: await compile({ files, signal }), summary: '周末咖啡摊现在可以试用了。' };
      } else {
        if (!generate) throw new GenerationError('尚未配置 DeepSeek 密钥。');
        await progress(base ? '正在从选定的试用稿准备本次修改。' : '已收到需求，正在规划页面和主要操作。');
        const replacement = await media?.replacement();
        selectedDesign = await media?.reference();
        const art = [
          media?.instructions,
          replacement
            ? '只替换选中对象的图片。使用新的图片地址 ' +
              replacement +
              ' 作为 img 的 src。保留其他商品、规则和样式。'
            : '',
        ]
          .filter(Boolean)
          .join('\n');
        const changed =
          replacement && meta.location ? replaceSingleAsset(initial, meta.location, replacement) : undefined;
        if (changed) {
          result = {
            files: changed,
            output: await compileProject({ files: changed, signal }),
            summary: '已替换选中图片，其他内容保持原样。',
          };
        } else
          result = await generate({
            ...ctx,
            compile: compileProject,
            progress,
            prompt,
            history,
            initial,
            checks,
            art,
            reference: selectedDesign,
            mediaTools: media?.tools,
          });
      }
      // Limit visual comparison to the chosen design or a reviewed desktop
      // screenshot from the exact build being edited, never a sibling branch.
      const reference = async () => {
        if (selectedDesign || !base || !priorChecks || !acceptance) return selectedDesign;
        const { rows } = await pool.query<{ screenshot: string }>(
          `SELECT f->>'screenshot' AS screenshot FROM review_attempts a,
           LATERAL jsonb_array_elements(a.report->'visual'->'frames') f
           WHERE a.project_id=$1 AND a.build_id=$2 AND f->>'view'='desktop'
             AND a.report->'visual'->>'mode'='full'
             AND a.report->'visual'->>'status' IN ('passed','warning')`,
          [projectId, base.id],
        );
        if (!rows[0]) return;
        const prev = await acceptance.evidence.read(rows[0].screenshot).catch(() => undefined);
        if (prev?.type === 'image/png') return (await processImage(prev.bytes, signal)).bytes;
      };
      let fullReview = false;
      for (let pass = 0; pass <= 2; pass++) {
        signal.throwIfAborted();
        const { files, output, summary } = result;
        const reuse = pass === 0 && !!meta.action;
        const snapshotDigest = reuse ? base!.snapshotDigest! : await sources.save(files);
        if (!reuse) await store.save(output);
        signal.throwIfAborted();
        if (!acceptance || !checks) {
          await progress('构建完成，正在校验并保存试用稿。');
          await finishBuild(pool, id, {
            digest: output.digest,
            snapshotDigest,
            summary: template ? undefined : summary,
          });
          return;
        }
        const build = await addCandidate(pool, id, { digest: output.digest, snapshotDigest, summary });
        lastCandidate = build.id;
        await progress(
          pass ? '已生成修复稿，正在新会话中复验全部条件。' : '可以开始试用，验收在独立浏览器里进行。',
        );
        // A price edit on an unapproved draft must not bypass its failed visual check.
        fullReview ||=
          !!meta.action ||
          (!template && (!priorChecks || visualMode(brief.prompt, initial, files) === 'full'));
        const rawReport = await review({
          ...ctx,
          ...acceptance,
          progress,
          build,
          checks,
          html: reuse ? output.html : await store.read(build.digest),
          sample: kind === 'coffee',
          visual: acceptance.engine.captureVisual
            ? {
                mode: fullReview ? 'full' : 'basic',
                prompt: [brief.prompt, meta.selection?.label, meta.feedback, ...history.slice(-2)]
                  .filter(Boolean)
                  .join('\n'),
                reference,
              }
            : undefined,
        });
        signal.throwIfAborted();
        const visualFailures =
          rawReport.visual?.status === 'failed'
            ? rawReport.visual.issues.filter((i) => i.severity === 'blocking')
            : [];
        const redraw = visualFailures.some((i) => i.kind === 'wrong_image');
        const budgetStopped = rawReport.steps.some((s) => s.issue === 'budget');
        const tools =
          !budgetStopped && redraw && rawReport.status === 'failed' && media
            ? await media.repairTools(pass + 1)
            : [];
        if (redraw && !tools.length && rawReport.visual) rawReport.visual.needsArtwork = true;
        const report = await recordAttempt(pool, id, rawReport);
        const failures = report.steps.filter((step) => step.status === 'failed');
        const awaitingArtwork =
          report.visual?.needsArtwork &&
          !failures.length &&
          visualFailures.every((i) => i.kind === 'wrong_image');
        if (
          report.status !== 'failed' ||
          budgetStopped ||
          meta.action === 'recheck' ||
          pass === 2 ||
          !generate ||
          kind === 'coffee' ||
          meta.selection?.replaceImage ||
          awaitingArtwork
        ) {
          const conclusion = budgetStopped
            ? '模型调用额度不足或已暂停，已停止后续操作并保留当前稿。'
            : report.status === 'passed'
              ? pass
                ? '修复后已重新通过全部检查，录像可回放。'
                : meta.action
                  ? '原稿已通过重新验收，无需修改。新录像已保存。'
                  : '已通过本次验收，点击小票查看录像。'
              : report.status === 'failed'
                ? report.visual?.needsArtwork
                  ? '配图需要修正，本轮没有剩余的重绘授权。已保留试用稿，请确认后再重绘。'
                  : meta.action === 'recheck'
                    ? '已保留原稿和新录像，仍有问题可点击「立即修复」。'
                    : '仍有结果与预期不符，已保留试用稿和失败证据。'
                : meta.action === 'repair' && pass === 0
                  ? report.note + '目前无法确认应用有问题，未修改原稿。'
                  : report.note;
          signal.throwIfAborted();
          await completeReview(pool, id, build.id, conclusion);
          return;
        }
        const first = failures[0];
        await progress(
          (first
            ? (first.judgment?.reason.replace(/[。！.!]+$/u, '') ??
              first.action + '后，预期 ' + first.expected + '，实际 ' + first.actual)
            : '发现 ' + visualFailures.length + ' 处影响使用的视觉问题') +
            '。正在修复（' +
            (pass + 1) +
            '/2）。',
        );
        result = await generate({
          ...ctx,
          compile: compileProject,
          progress,
          prompt,
          history,
          initial: await sources.read(snapshotDigest),
          checks,
          failures,
          ...(visualFailures.length && {
            repairRound: pass + 1,
            visualFailures: visualFailures.filter((i) => i.kind !== 'wrong_image' || tools.length),
          }),
          ...(tools.length && { mediaTools: tools }),
        });
      }
    } catch (error) {
      const message = signal.aborted
        ? '制作已中止，请重新尝试。'
        : error instanceof BuildError || error instanceof GenerationError || error instanceof BudgetError
          ? error.message.slice(0, 900)
          : '制作未完成，请检查本地服务后重试。';
      // A failed repair should preserve its inspected candidate and evidence.
      // Cancellation is a separate terminal transition and cannot commit.
      if (lastCandidate && !signal.aborted) {
        try {
          await completeReview(pool, id, lastCandidate, message + ' 已保留试用稿。');
          return;
        } catch {
          /* Recheck state in failRun. */
        }
      }
      await failRun(pool, id, message).catch(() => console.error('任务状态将由恢复检查处理。'));
    } finally {
      clearInterval(pulse);
    }
  }

  return {
    launch(id: string, kind: Kind) {
      const controller = new AbortController();
      const previous = active.get(id);
      const done = Promise.resolve(previous?.done)
        .then(() =>
          metered ? withRunBudget(pool, id, () => run(id, controller, kind)) : run(id, controller, kind),
        )
        .finally(() => {
          if (active.get(id)?.controller === controller) active.delete(id);
        });
      active.set(id, { controller, done });
    },
    abort(id: string) {
      active.get(id)?.controller.abort();
    },
    async close() {
      clearInterval(recovery);
      for (const job of active.values()) job.controller.abort();
      await Promise.allSettled(Array.from(active.values(), (job) => job.done));
    },
  };
}
