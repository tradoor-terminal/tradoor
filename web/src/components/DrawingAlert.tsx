// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** An alert on a drawing, from its bar: when it fires, how often, and what it says; over it, those it has already. */
import { createSignal, For, Show } from 'solid-js';
import { setOverlay } from '../app/ui';
import { BAND_CONDITIONS, conditionLabel, CONDITIONS } from '../lib/alert-rules';
import { alertState, createDrawingAlert, deleteAlert, titleOf } from '../lib/alerts';
import { errorText, type AlertCondition, type Drawing } from '../lib/api';
import { KIND_NAMES } from '../lib/drawing-options';
import { tl, tlf } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { toast } from '../lib/toasts';

export function DrawingAlert(props: { drawing: Drawing; /** The chart is on a log scale. */ log: boolean; atPrice?: number; onDone(): void }) {
  const on = props.drawing;
  const conditions = on.kind === 'rect' || on.kind === 'channel' ? BAND_CONDITIONS : CONDITIONS;
  const [condition, setCondition] = createSignal<AlertCondition>(conditions[0]!.value);
  const [every, setEvery] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [problem, setProblem] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const has = () => alertState.alerts.filter((a) => a.drawing === on.id && a.active);
  const create = async () => {
    setBusy(true);
    try {
      const made = await createDrawingAlert(on.market, { id: on.id, log: props.log }, condition(), message().trim() || null, props.atPrice, every());
      toast({ tone: 'info', title: 'Alert created', body: titleOf(made) }, 4_000);
      props.onDone();
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  };
  return (
    <form
      class="al-form dalert"
      // Its keys are its own: Delete in its message is not the drawing's.
      on:keydown={(e: KeyboardEvent) => e.key !== 'Escape' && e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <div class="al-form-title">{tlf('Alert on: {0}', tl(KIND_NAMES[on.kind] ?? on.kind))}</div>
      <For each={has()}>
        {(a) => (
          <div class="dalert-row">
            <span class="grow">
              {tl(conditionLabel(a.condition))} · {tl(a.repeat ? 'Every time' : 'Only once')}
            </span>
            <button type="button" class="pdel" aria-label={tl('Delete')} onClick={() => deleteAlert(a.id).catch((e) => setProblem(errorText(e)))}>
              <Icon name="close" size={11} />
            </button>
          </div>
        )}
      </For>
      <Show
        when={alertState.account}
        fallback={
          <>
            <div class="rl-note rl-page">{tl('Alerts are kept for an account: sign in with Telegram or Discord to make one.')}</div>
            <div class="al-form-actions">
              <button type="button" class="tb on" onClick={() => (props.onDone(), setOverlay({ kind: 'settings' }))}>
                <span>{tl('Sign in')}</span>
              </button>
            </div>
          </>
        }
      >
        <label>
          <span>{tl('Condition')}</span>
          <select value={condition()} onChange={(e) => setCondition(e.currentTarget.value as AlertCondition)}>
            <For each={conditions}>{(c) => <option value={c.value}>{tl(c.label)}</option>}</For>
          </select>
        </label>
        <label>
          <span>{tl('Trigger')}</span>
          <select value={every() ? 'every' : 'once'} onChange={(e) => setEvery(e.currentTarget.value === 'every')}>
            <option value="once">{tl('Only once')}</option>
            <option value="every">{tl('Every time')}</option>
          </select>
        </label>
        <label>
          <span>{tl('Message')}</span>
          <input placeholder={tl('Optional')} maxLength={280} value={message()} onInput={(e) => setMessage(e.currentTarget.value)} />
        </label>
        <div class="rl-note">{tl('It moves with the drawing, and watches on past its ends.')}</div>
        <Show when={problem()}>
          <div class="rl-note rl-error">▲ {tl(problem())}</div>
        </Show>
        <div class="al-form-actions">
          <button type="button" class="tb" onClick={() => props.onDone()}>
            <span>{tl('Cancel')}</span>
          </button>
          <button type="submit" class="tb on" disabled={busy()}>
            <span>{tl('Create')}</span>
          </button>
        </div>
      </Show>
    </form>
  );
}
