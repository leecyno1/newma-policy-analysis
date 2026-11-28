window.__ModuleLoader__.load({
  id: 'newma-policy-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const panelId = 'newma-policy'
    const service = 'http://127.0.0.1:18953/mod-runtime/policy-analysis/'
    const views = [
      ['policy-analysis', '政策渠道'],
      ['policy-calendar', '政策日历'],
      ['policy-flow', '政策流'],
      ['policy-interpretation', '政策解读'],
    ]

    function PolicyPanel() {
      return h('section', {
        'aria-labelledby': 'newma-policy-title',
        style: { padding: '24px', overflow: 'auto', color: 'var(--dsw-alias-label-primary)' },
      },
      h('h1', { id: 'newma-policy-title' }, '政策研究'),
      h('p', null, '先启动本机 Newma 政策研究服务，再在新标签页打开工作区。'),
      h('nav', { 'aria-label': '政策工作区' },
        h('ul', { style: { display: 'grid', gap: '12px', paddingInlineStart: '24px' } },
          views.map(([id, label]) => h('li', { key: id },
            h('a', {
              href: service + '?mod=' + id,
              target: '_blank',
              rel: 'noopener noreferrer',
              style: { color: 'var(--dsw-alias-label-primary)', textDecoration: 'underline' },
            }, label))))))
    }

    function PolicyIcon() {
      return h('span', { 'aria-hidden': true, style: { fontSize: '0.9em' } }, '策')
    }

    function apply(ctx) {
      const removeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: panelId, order: 16, label: '政策研究',
      }, PolicyIcon))
      const removePanel = ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: panelId,
      }, PolicyPanel))

      return () => {
        if (typeof removePanel === 'function') removePanel()
        if (typeof removeSidebar === 'function') removeSidebar()
      }
    }

    const inject = ['slots']
    apply.inject = inject
    return { apply, inject }
  },
})
