import { Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'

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
  return (
    <div className={className}>
      <Search size={16} />
      <input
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
