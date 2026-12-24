window.__ModuleLoader__.load({
  id: 'dsh-subagent-forge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PACKAGE = 'dsh-subagent-forge'
    const CONFIG_SLOT = 'plugins.bundle.config'
    const ENDPOINT = '/subagent-forge/config'
    const CATALOG = '/subagent-forge/catalog'

    const DICT_EN = {
      title: 'Models agents may choose',
      hint: 'Agents use list_forge_models to read these IDs and descriptions. Enter each model_id as provider/model. An empty list lets subagents inherit only the parent’s model.',
      route: 'Model ID',
      description: 'Description for the agent',
      descriptionPlaceholder: 'What this model is good at — the agent reads this when choosing a model.',
      noDescription: 'No custom description. Add one to help agents choose between models.',
      add: 'Add model',
      discover: 'Add models from my providers',
      discovering: 'Reading providers…',
      discovered: 'Models added to the draft. Select Save to apply them.',
      noneNew: 'Every advertised model is already in the list.',
      discoverFailed: 'Could not read the provider catalog.',
      remove: 'Remove',
      grantHint: 'Each launch requires a unique name among siblings and an explicit can_delegate choice. Saving updates only the Forge model list.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved in the DSH configuration.',
      noEditor: 'The DSH configuration editor is unavailable in this profile.',
      inactive: 'Forge is inactive. Reopen the plugin page.',
      forbidden: 'Only the owner can manage models from the local DSH interface.',
      invalidRoute: 'Use provider/model for each model ID.',
      notApplied: 'The server returned a different model list. Your draft was kept; reload the page to review the applied configuration.',
      invalidResponse: 'The server returned an invalid response.',
      loadFailed: 'Could not load the configuration.',
      saveFailed: 'Could not save the configuration.',
      retry: 'Retry',
      loading: 'Loading…',
      noModels: 'No models yet.',
    }

    const DICT_RU = {
      title: 'Модели, доступные агентам',
      hint: 'Агенты получают список моделей и их описания через list_forge_models. Укажите model_id в формате provider/model. Если список пуст, субагенты могут только наследовать модель родителя.',
      route: 'ID модели',
      description: 'Описание для агента',
      descriptionPlaceholder: 'Чем хороша эта модель — агент читает это при выборе.',
      noDescription: 'Добавьте описание, чтобы агентам было проще выбрать модель.',
      add: 'Добавить модель',
      discover: 'Добавить модели из провайдеров',
      discovering: 'Читаем провайдеров…',
      discovered: 'Модели добавлены в черновик. Нажмите «Сохранить», чтобы применить изменения.',
      noneNew: 'Все объявленные модели уже в списке.',
      discoverFailed: 'Не удалось прочитать каталог провайдеров.',
      remove: 'Удалить',
      grantHint: 'При каждом запуске нужны имя, уникальное среди субагентов одного родителя, и явное значение can_delegate. При сохранении меняется только список моделей Forge.',
      save: 'Сохранить',
      saving: 'Сохраняем…',
      saved: 'Список сохранён в настройках DSH.',
      noEditor: 'В этом профиле недоступен редактор настроек DSH.',
      inactive: 'Forge неактивен. Откройте страницу плагина заново.',
      forbidden: 'Управлять моделями может только владелец через локальный интерфейс DSH.',
      invalidRoute: 'Укажите ID каждой модели в формате provider/model.',
      notApplied: 'Сервер вернул другую конфигурацию. Черновик сохранён в форме; перезагрузите страницу, чтобы проверить применённое значение.',
      invalidResponse: 'Сервер вернул некорректный ответ.',
      loadFailed: 'Не удалось загрузить конфигурацию.',
      saveFailed: 'Не удалось сохранить конфигурацию.',
      retry: 'Повторить',
      loading: 'Загрузка…',
      noModels: 'Моделей пока нет.',
    }

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: 16, color: 'var(--dsw-alias-label-primary)' },
      title: { fontSize: 15, fontWeight: 600, margin: 0 },
      hint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', overflowWrap: 'anywhere' },
      input: {
        flex: 1, minWidth: 0, padding: '6px 8px', fontSize: 12,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12 },
      textarea: {
        flex: 'none', width: '100%', boxSizing: 'border-box',
        minHeight: 40, resize: 'vertical', lineHeight: 1.45, fontFamily: 'inherit',
      },
      modelCard: {
        display: 'flex', flexDirection: 'column', gap: 6, padding: 10,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
      },
      emptyHint: { margin: 0, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      button: {
        padding: '6px 12px', fontSize: 12, cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      buttonPrimary: {
        padding: '6px 14px', fontSize: 12, cursor: 'pointer', fontWeight: 600,
        color: 'var(--dsw-alias-label-primary-foreground)',
        background: 'var(--dsw-alias-button-primary-fill)', border: 'none', borderRadius: 6,
      },
      ghost: {
        padding: '6px 10px', fontSize: 12, cursor: 'pointer',
        color: 'var(--dsw-alias-label-secondary)', background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
      },
      card: {
        display: 'flex', flexDirection: 'column', gap: 10, padding: 12,
        background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10,
      },
      status: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
    }

    /** Match Host normalization, but reject malformed responses instead of hiding them. */
    function normalize(list) {
      if (!Array.isArray(list)) throw new Error('models must be an array')
      const seen = new Set()
      const out = []
      for (const model of list) {
        if (model === null || typeof model !== 'object' || Array.isArray(model)
          || typeof model.route !== 'string'
          || (model.description !== undefined && typeof model.description !== 'string')) {
          throw new Error('each model must have a string route and description')
        }
        const route = model.route.trim()
        if (route.length === 0 || seen.has(route)) continue
        seen.add(route)
        out.push({ route, description: model.description ?? '' })
      }
      return out
    }

    function configuration(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('configuration must be an object')
      }
      return { models: normalize(value.models) }
    }

    function errorMessage(error) {
      return typeof error?.message === 'string' ? error.message : String(error)
    }

    function Page(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading', value: null, dirty: false, message: '', error: '' })
      // The ref is also a synchronous lock: disabled controls alone cannot stop
      // two callbacks dispatched before React renders the new busy state.
      const lifecycle = React.useRef({ mounted: false, operation: null, generation: 0, state })
      const current = lifecycle.current
      // Text edits may be batched before a render. Only a structural change or
      // an applied remote value invalidates callbacks for the previous rows.
      const generation = current.generation

      function update(change) {
        if (!current.mounted) return
        current.state = typeof change === 'function' ? change(current.state) : change
        setState(current.state)
      }

      function begin(phase) {
        if (!current.mounted || current.operation !== null) return undefined
        const operation = { controller: new AbortController() }
        current.operation = operation
        update((prev) => ({ ...prev, phase, error: '', message: '' }))
        return operation
      }

      function active(operation) {
        return current.mounted && current.operation === operation && !operation.controller.signal.aborted
      }

      function finish(operation, change, replacesDraft = false) {
        if (!active(operation)) return
        current.operation = null
        if (replacesDraft) current.generation += 1
        update(change)
      }

      async function request(url, operation, options = {}) {
        const response = await fetch(url, { ...options, signal: operation.controller.signal })
        let body
        try {
          body = await response.json()
        } catch {
          throw new Error(`${t('invalidResponse')} HTTP ${response.status}`)
        }
        if (!response.ok) {
          if (response.status === 403) throw new Error(t('forbidden'))
          if (body?.code === 'FORGE_NO_EDITOR') throw new Error(t('noEditor'))
          if (body?.code === 'FORGE_INACTIVE') throw new Error(t('inactive'))
          throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
        }
        if (body === null || typeof body !== 'object' || !Object.hasOwn(body, 'value')) {
          throw new Error(t('invalidResponse'))
        }
        return body.value
      }

      const load = React.useCallback(async () => {
        // A retry callback retained from an old render cannot reload a live draft.
        if (!['loading', 'error'].includes(current.state.phase)) return
        const operation = begin('loading')
        if (operation === undefined) return
        try {
          const value = configuration(await request(ENDPOINT, operation, { headers: { accept: 'application/json' } }))
          finish(operation, { phase: 'ready', value, dirty: false, message: '', error: '' }, true)
        } catch (error) {
          finish(operation, { phase: 'error', value: null, dirty: false, message: '', error: errorMessage(error) })
        }
      }, [])

      React.useEffect(() => {
        current.mounted = true
        void load()
        return () => {
          current.mounted = false
          const operation = current.operation
          current.operation = null
          operation?.controller.abort()
        }
      }, [load])

      function editable() {
        return current.mounted && current.operation === null && current.state.phase === 'ready'
          && current.generation === generation
      }

      function editModels(change, structural = false) {
        if (!editable()) return
        if (structural) current.generation += 1
        update((prev) => ({
          ...prev, dirty: true, error: '', message: '',
          value: { ...prev.value, models: change(prev.value.models) },
        }))
      }

      const setModel = (index, patch) => editModels((models) => models.map((model, at) => at === index ? { ...model, ...patch } : model))
      const addModel = () => editModels((models) => [...models, { route: '', description: '' }], true)
      const removeModel = (index) => editModels((models) => models.filter((_, at) => at !== index), true)

      const discover = async () => {
        if (!editable()) return
        const operation = begin('discovering')
        if (operation === undefined) return
        try {
          const catalog = configuration(await request(CATALOG, operation, { headers: { accept: 'application/json' } }))
          finish(operation, (prev) => {
            const known = new Set(prev.value.models.map((model) => model.route.trim()))
            const added = catalog.models.filter((model) => !known.has(model.route))
            return {
              ...prev,
              phase: 'ready',
              value: { ...prev.value, models: [...prev.value.models, ...added] },
              dirty: prev.dirty || added.length > 0,
              message: added.length === 0 ? t('noneNew') : t('discovered'),
              error: '',
            }
          }, true)
        } catch (error) {
          finish(operation, (prev) => ({ ...prev, phase: 'ready', error: `${t('discoverFailed')} ${errorMessage(error)}` }))
        }
      }

      const save = async () => {
        if (!editable() || !current.state.dirty) return
        const operation = begin('saving')
        if (operation === undefined) return
        try {
          const sent = configuration(current.state.value)
          for (const { route } of sent.models) {
            const slash = route.indexOf('/')
            if (slash < 1 || slash === route.length - 1) throw new Error(t('invalidRoute'))
          }
          const value = configuration(await request(ENDPOINT, operation, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ value: sent }),
          }))
          // The POST waits for Config Editor. A follow-up GET could race a
          // concurrent edit or read from a different plugin instance.
          if (JSON.stringify(value.models) !== JSON.stringify(sent.models)) throw new Error(t('notApplied'))
          finish(operation, { phase: 'ready', value, dirty: false, message: t('saved'), error: '' }, true)
        } catch (error) {
          finish(operation, (prev) => ({ ...prev, phase: 'ready', error: `${t('saveFailed')} ${errorMessage(error)}` }))
        }
      }

      if (state.phase === 'loading') return h('div', { style: S.page }, h('p', { role: 'status', style: S.hint }, t('loading')))
      if (state.phase === 'error') {
        return h('div', { style: S.page },
          h('p', { role: 'alert', style: S.error }, `${t('loadFailed')} ${state.error}`),
          h('div', { style: S.row }, h('button', { type: 'button', style: S.button, onClick: load }, t('retry'))))
      }

      const models = state.value.models ?? []
      const saving = state.phase === 'saving'
      const busy = saving || state.phase === 'discovering'

      return h('div', { style: S.page },
        h('div', { style: S.card },
          h('h3', { style: S.title }, t('title')),
          h('p', { style: S.hint }, t('hint')),
          models.length === 0 ? h('p', { style: S.hint }, t('noModels')) : null,
          ...models.map((model, index) => {
            const description = model.description ?? ''
            const rows = Math.min(6, Math.max(2, Math.ceil(description.length / 80)))
            return h('div', { style: S.modelCard, key: index },
              h('div', { style: S.row },
                h('input', {
                  style: { ...S.input, ...S.mono },
                  value: model.route ?? '',
                  disabled: busy,
                  placeholder: 'provider/model',
                  'aria-label': t('route'),
                  spellCheck: false,
                  autoComplete: 'off',
                  onChange: (event) => setModel(index, { route: event.target.value }),
                }),
                h('button', { type: 'button', style: S.ghost, onClick: () => removeModel(index), disabled: busy }, t('remove'))),
              h('textarea', {
                style: { ...S.input, ...S.textarea },
                value: description,
                disabled: busy,
                rows,
                placeholder: t('descriptionPlaceholder'),
                'aria-label': t('description'),
                onChange: (event) => setModel(index, { description: event.target.value }),
              }),
              description.trim().length === 0 ? h('p', { style: S.emptyHint }, t('noDescription')) : null)
          }),
          h('div', { style: S.row },
            h('button', { type: 'button', style: S.button, onClick: addModel, disabled: busy }, t('add')),
            h('button', { type: 'button', style: S.ghost, onClick: discover, disabled: busy },
              state.phase === 'discovering' ? t('discovering') : t('discover')))),
        h('div', { style: S.card },
          h('p', { style: S.hint }, t('grantHint'))),
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            style: { ...S.buttonPrimary, opacity: state.dirty && !busy ? 1 : 0.55, cursor: state.dirty && !busy ? 'pointer' : 'default' },
            disabled: !state.dirty || busy,
            onClick: save,
          }, saving ? t('saving') : t('save')),
          state.error ? h('span', { role: 'alert', style: S.error }, state.error) : null,
          h('span', { role: 'status', style: S.status }, state.error ? '' : state.message)))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('subagent-forge', 'en', DICT_EN))
        ctx.effect(() => ctx.locale.register('subagent-forge', 'ru', DICT_RU))
        const t = ctx.locale.bind('subagent-forge')
        ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({
          name: CONFIG_SLOT,
          key: PACKAGE,
        }, ({ view }) => view === 'page' ? h(Page, { t }) : null))
      },
    }
  },
})
