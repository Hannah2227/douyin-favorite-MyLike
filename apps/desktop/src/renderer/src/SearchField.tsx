import { Search, X } from 'lucide-react'
import { useEffect, useState, useRef } from 'react'

export function SearchField({
  value,
  submit,
  className,
  label,
  placeholder,
  clearLabel,
  maxLength
}: {
  value: string
  submit: (value: string) => void
  className: string
  label: string
  placeholder: string
  clearLabel: string
  maxLength?: number
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (
        event.ctrlKey &&
        event.key.toLowerCase() === 'k' &&
        !document.querySelector('dialog[open]') &&
        !input.current?.closest('[inert]')
      ) {
        event.preventDefault()
        input.current?.focus()
        input.current?.select()
      }
    }
    const outside = (event: PointerEvent) => {
      const field = input.current?.parentElement
      if (
        field &&
        field.contains(document.activeElement) &&
        !event.composedPath().includes(field) &&
        document.activeElement instanceof HTMLElement
      )
        document.activeElement.blur()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', focus)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', focus)
    }
  }, [])
  return (
    <div className={className}>
      <Search size={16} />
      <input
        ref={input}
        aria-label={label}
        type="search"
        value={draft}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (draft !== value) submit(draft)
        }}
      />
      {(draft || value) && (
        <button
          type="button"
          aria-label={clearLabel}
          // A mouse click must not expand the field and move this button before mouseup.
          onMouseDown={(event) => {
            if (event.button === 0) event.preventDefault()
          }}
          onClick={() => {
            setDraft('')
            if (value) submit('')
          }}
        >
          <X size={14} />
        </button>
      )}
    </div>
  )
}
