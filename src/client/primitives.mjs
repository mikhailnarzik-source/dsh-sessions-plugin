/**
 * Примитивы клиента: кнопки, модалка, списки, свёрнутые блоки.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */

/**
 * React/portal передаются фабрикой: в листьях нет статического import 'react',
 * иначе esbuild вынес бы top-level require за пределы loader-а.
 * prefix — префикс CSS-классов встроенного диалога удаления (бывшая константа P).
 */
export function makePrimitives({ h, createPortal, React, prefix, CloseIcon }) {
    /** Свёрнутая строка плагина: заголовок, пояснение и «Открыть». */
    /** Кнопка-шеврон: развернуть и свернуть. Виден в любой теме (currentColor). */
    function ToggleIcon({ open, onClick }) {
      return h(
        'button',
        {
          type: 'button',
          onClick,
          title: open ? 'Свернуть' : 'Открыть',
          'aria-label': open ? 'Свернуть' : 'Открыть',
          'aria-expanded': open ? 'true' : 'false',
          style: {
            position: 'absolute',
            // Свёрнутая карточка: по центру по вертикали. Развёрнутая: в углу.
            top: open ? 8 : '50%',
            transform: open ? 'none' : 'translateY(-50%)',
            right: 8,
            zIndex: 2,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 32,
            height: 32,
            padding: 0,
            borderRadius: 10,
            border: '1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.32))',
            background: 'transparent',
            color: 'var(--dsw-alias-label-primary, inherit)',
            cursor: 'pointer',
          },
        },
        h(
          'svg',
          {
            width: 16,
            height: 16,
            viewBox: '0 0 24 24',
            fill: 'none',
            'aria-hidden': 'true',
            focusable: 'false',
            style: { transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s ease' },
          },
          h('path', {
            d: 'M6 15l6-6 6 6',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
      )
    }

function CollapsedItem({ title, summary, badge, children }) {
      const [open, setOpen] = React.useState(false)
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            position: 'relative',
            padding: '10px 44px 12px 12px',
            borderRadius: 10,
            border: '1px solid rgba(128,128,128,0.28)',
            background: 'rgba(128,128,128,0.07)',
            boxSizing: 'border-box',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { fontSize: 13, fontWeight: 600, flex: '0 0 auto' } }, title),
          badge !== undefined && badge !== ''
            ? h(
                'span',
                {
                  style: {
                    fontSize: 10.5,
                    padding: '1px 7px',
                    borderRadius: 8,
                    background: 'rgba(106,139,208,0.22)',
                    opacity: 0.9,
                    flex: '0 0 auto',
                  },
                },
                badge,
              )
            : null,
          h(
            'span',
            {
              style: {
                flex: 1,
                fontSize: 11.5,
                opacity: 0.6,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            summary ?? '',
          ),
          h(ToggleIcon, { open, onClick: () => setOpen(!open) }),
        ),
        open
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  paddingTop: 10,
                  marginTop: 2,
                  borderTop: '1px solid rgba(128,128,128,0.24)',
                },
              },
              children,
            )
          : null,
      )
    }

    /**
     * Host-style modal: mask, dialog, header with title and close, description,
     * body and footer. Escape and mask clicks close; focus enters the dialog and
     * returns to the previously focused element on close.
     */
    function Modal({ open, onClose, closeLabel, title, description, footer, children, busy, role }) {
      const dialogRef = React.useRef(null)

      React.useEffect(() => {
        if (!open) return undefined
        const node = dialogRef.current
        const previous = document.activeElement
        const focusableSelector = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
        const focusTarget = node !== null
          ? node.querySelector('[data-modal-autofocus]') ?? node.querySelector(focusableSelector) ?? node
          : null
        if (focusTarget !== null && typeof focusTarget.focus === 'function') {
          focusTarget.focus({ preventScroll: true })
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !event.shiftKey) {
            event.preventDefault()
            onClose()
            return
          }
          if (event.key !== 'Tab' || node === null) return
          const items = [...node.querySelectorAll(focusableSelector)].filter((element) => !element.closest('[inert], [hidden]'))
          if (items.length === 0) {
            event.preventDefault()
            node.focus({ preventScroll: true })
            return
          }
          const first = items[0]
          const last = items[items.length - 1]
          const active = document.activeElement
          const leavingStart = event.shiftKey && (active === first || active === node)
          const leavingEnd = !event.shiftKey && active === last
          if (leavingStart || leavingEnd) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus({ preventScroll: true })
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          if (previous instanceof HTMLElement && previous.isConnected) {
            previous.focus({ preventScroll: true })
          }
        }
      }, [open])

      if (!open) return null
      return createPortal(h('div', { className: `${prefix}-root`, role: 'presentation' }, [
        h('div', {
          key: 'mask',
          className: `${prefix}-mask`,
          'aria-hidden': true,
          onClick: busy ? undefined : onClose,
        }),
        h('div', {
          key: 'dialog',
          ref: dialogRef,
          tabIndex: -1,
          className: `${prefix}-dialog`,
          role: typeof role === 'string' && role !== '' ? role : 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
        }, [
          h('div', { key: 'content', className: `${prefix}-content` }, [
            h('div', { key: 'header', className: `${prefix}-header` }, [
              h('h2', { key: 'title', className: `${prefix}-title` }, title),
              h('button', {
                key: 'close',
                type: 'button',
                className: `${prefix}-close`,
                'aria-label': closeLabel,
                disabled: busy === true,
                onClick: onClose,
              }, h(CloseIcon, { size: 14 })),
            ]),
            description !== undefined && description !== '' ? h('p', {
              key: 'description',
              className: `${prefix}-description`,
            }, description) : null,
            children !== undefined && children !== null ? h('div', {
              key: 'body',
              className: `${prefix}-body`,
            }, children) : null,
          ]),
          footer !== undefined && footer !== null ? h('div', {
            key: 'footer',
            className: `${prefix}-footer`,
          }, footer) : null,
        ]),
      ]), document.body)
    }

    function Button({ variant, danger, onClick, disabled, children }) {
      const classes = [`${prefix}-button`]
      if (variant === 'primary') classes.push(`${prefix}-button-primary`)
      else classes.push(`${prefix}-button-outline`)
      if (danger === true) classes.push(`${prefix}-button-delete`)
      return h('button', {
        type: 'button',
        className: classes.join(' '),
        disabled: disabled === true,
        onClick,
      }, children)
    }

    /** Expandable list of linked Sessions. */
    function RelatedList({ rows, open, onToggle, t }) {
      return h('details', {
        className: `${prefix}-details`,
        open,
        onToggle: (event) => onToggle(event.currentTarget.open),
      }, [
        h('summary', { key: 'summary', className: `${prefix}-summary` },
          t('related.show', { count: String(rows.length) })),
        h('div', { key: 'list', className: `${prefix}-list` }, rows.map((row) => h('div', {
          key: row.sessionId,
          className: `${prefix}-row`,
        }, [
          h('span', { key: 'title', className: `${prefix}-row-title` }, row.title === '' ? t('related.untitled') : row.title),
          h('span', { key: 'meta', className: `${prefix}-row-meta` }, [
            row.relation === 'parent' ? t('related.parent') : t('related.child'),
            row.running === true ? t('related.running') : null,
          ].filter(Boolean).join(' · ')),
        ]))),
      ])
    }

    /** Expandable list of project paths the Session named. */
    function FilesList({ files, open, onToggle, t }) {
      return h('details', {
        className: `${prefix}-details`,
        open,
        onToggle: (event) => onToggle(event.currentTarget.open),
      }, [
        h('summary', { key: 'summary', className: `${prefix}-summary` },
          t('files.show', { count: String(files.length) })),
        h('div', { key: 'list', className: `${prefix}-list` }, files.map((file) => h('div', {
          key: file.relative,
          className: `${prefix}-path`,
        }, file.relative))),
      ])
    }

  return { ToggleIcon, CollapsedItem, Button, Modal, RelatedList, FilesList }
}
