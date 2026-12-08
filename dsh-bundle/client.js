/**
 * dsh-select-explain 的浏览器半侧：在 DSH 设置页注册「划词提问」一节。
 *
 * 只依赖宿主提供的 React 与 slots，不 import 任何 DSH Client 包。
 * 配置读写走宿主插件注册的 /dsh-select-explain-api/config。
 */

window.__ModuleLoader__.load({
  id: 'dsh-select-explain',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/dsh-select-explain-api/config'

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-secondary, #3a3d47)',
      background: 'var(--dsw-alias-bg-layer-2, #24262e)',
      color: 'var(--dsw-alias-label-primary, #e8eaf0)',
      fontSize: 13,
      fontFamily: 'inherit',
    }

    const labelStyle = {
      display: 'block',
      margin: '0 0 5px',
      color: 'var(--dsw-alias-label-secondary, #a8adba)',
      fontSize: 12,
    }

    const rowStyle = { margin: '0 0 14px' }

    function Field(props) {
      return h(
        'div',
        { style: rowStyle },
        h('label', { style: labelStyle }, props.label),
        h('input', {
          style: inputStyle,
          value: props.value == null ? '' : String(props.value),
          placeholder: props.placeholder || '',
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #7b8190)', fontSize: 11, marginTop: 4 } }, props.hint) : null,
      )
    }

    function Check(props) {
      return h(
        'label',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            margin: '0 0 10px',
            color: 'var(--dsw-alias-label-primary, #e8eaf0)',
            fontSize: 13,
            cursor: 'pointer',
          },
        },
        h('input', {
          type: 'checkbox',
          checked: !!props.checked,
          onChange: (event) => props.onChange(event.target.checked),
        }),
        props.label,
      )
    }

    function SettingsSection() {
      const [cfg, setCfg] = React.useState(null)
      const [error, setError] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [saving, setSaving] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        fetch(API, { headers: { Accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return
            if (!data || data.ok !== true) throw new Error((data && data.error) || '读取失败')
            setCfg(data.config || {})
          })
          .catch((err) => {
            if (alive) setError(err && err.message ? err.message : String(err))
          })
        return () => {
          alive = false
        }
      }, [])

      if (error) {
        return h(
          'div',
          { style: { padding: 12, color: 'var(--dsw-alias-label-danger, #ff8f8f)', fontSize: 13 } },
          '读取配置失败：' + error,
        )
      }
      if (!cfg) {
        return h('div', { style: { padding: 12, color: 'var(--dsw-alias-label-secondary, #a8adba)', fontSize: 13 } }, '正在读取配置…')
      }

      const set = (key, value) => setCfg((previous) => Object.assign({}, previous, { [key]: value }))

      const save = () => {
        setSaving(true)
        setStatus('')
        const payload = Object.assign({}, cfg, {
          maxTokens: Number(cfg.maxTokens) || 900,
          temperature: Number(cfg.temperature) || 0.3,
          bubbleMaxChars: Number(cfg.bubbleMaxChars) || 240,
          speakMaxChars: Number(cfg.speakMaxChars) || 480,
          documentContextMaxChars: Number(cfg.documentContextMaxChars) || 20000,
        })
        fetch(API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ config: payload }),
        })
          .then((response) => response.json())
          .then((data) => {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '保存失败')
            setCfg(data.config || payload)
            setStatus('已保存，应用正在重启以生效。')
          })
          .catch((err) => setStatus('保存失败：' + (err && err.message ? err.message : String(err))))
          .then(() => setSaving(false))
      }

      return h(
        'div',
        { style: { maxWidth: 720, padding: '4px 2px 16px' } },
        h(
          'div',
          { style: { color: 'var(--dsw-alias-label-secondary, #a8adba)', fontSize: 12, lineHeight: 1.7, marginBottom: 16 } },
          '应用在 DSH 启动时自动拉起。这里的修改会写入 profile 下的 config.json，并重启应用生效。',
        ),
        h(Field, {
          label: '划词提问热键',
          value: cfg.hotkey,
          placeholder: 'Alt+Shift+D',
          onChange: (value) => set('hotkey', value),
          hint: '选中文字后按这个组合键，打开提问框。',
        }),
        h(Field, {
          label: '快速解释热键',
          value: cfg.quickHotkey,
          placeholder: 'Alt+Shift+E',
          onChange: (value) => set('quickHotkey', value),
          hint: '跳过提问框，直接解释选中文字。',
        }),
        h(Field, {
          label: '截图提问热键',
          value: cfg.shotHotkey,
          placeholder: 'Ctrl+Alt+S',
          onChange: (value) => set('shotHotkey', value),
          hint: '框选屏幕区域后提问。',
        }),
        h(Field, {
          label: '模型',
          value: cfg.model,
          placeholder: 'deepseek-flash',
          onChange: (value) => set('model', value),
          hint: '例如 deepseek-flash 或 deepseek-reasoner。',
        }),
        h(Field, {
          label: 'max_tokens',
          value: cfg.maxTokens,
          placeholder: '2000',
          onChange: (value) => set('maxTokens', value),
          hint: '太小会被思考过程占满而正文为空；建议 2000 以上。',
        }),
        h(Check, {
          label: '抓取当前文档全文作为背景',
          checked: cfg.documentContext !== false,
          onChange: (value) => set('documentContext', value),
        }),
        h(Check, {
          label: '答案自动朗读（需要 dsh-pet 在运行）',
          checked: cfg.speakAnswer !== false,
          onChange: (value) => set('speakAnswer', value),
        }),
        h(Check, {
          label: '流式分段朗读（长答案边生成边读）',
          checked: cfg.speakStreaming !== false,
          onChange: (value) => set('speakStreaming', value),
        }),
        h(Field, {
          label: '朗读音色',
          value: cfg.voiceName,
          placeholder: 'edge/zh-CN-XiaoxiaoNeural',
          onChange: (value) => set('voiceName', value),
          hint: '留空使用桌宠默认音色；Edge 音色需要 provider 前缀。',
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 18 } },
          h(
            'button',
            {
              type: 'button',
              disabled: saving,
              onClick: save,
              style: {
                padding: '7px 16px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-primary, #4b5160)',
                background: 'var(--dsw-alias-bg-layer-3, #30333d)',
                color: 'var(--dsw-alias-label-primary, #e8eaf0)',
                fontSize: 13,
                cursor: saving ? 'default' : 'pointer',
                opacity: saving ? 0.6 : 1,
              },
            },
            saving ? '保存中…' : '保存并重启应用',
          ),
          status
            ? h('span', { style: { color: 'var(--dsw-alias-label-secondary, #a8adba)', fontSize: 12 } }, status)
            : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', function* () {
          yield ctx.slots.register(
            {
              name: 'settings.section',
              id: 'select-explain-config',
              order: 40,
              label: () => '划词提问',
            },
            SettingsSection,
          )
        })
      },
    }
  },
})
