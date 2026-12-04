import { useEffect, useId, useRef, useState } from 'react'

interface QuestionDropdownProps {
  id: string
  label: string
  placeholder: string
  options: readonly string[]
  value: string
  disabled?: boolean
  describedBy?: string
  onChange: (value: string) => void
}

// A select-only combobox. Unlike a native <select>, the closed control and every option wrap
// onto multiple lines so long questions are always readable in full.
function QuestionDropdown({ id, label, placeholder, options, value, disabled, describedBy, onChange }: QuestionDropdownProps) {
  const listId = useId()
  const labelId = `${id}-label`
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const selectedIndex = options.indexOf(value)

  useEffect(() => {
    if (!open) return
    function closeOnOutsideClick(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutsideClick)
    return () => document.removeEventListener('mousedown', closeOnOutsideClick)
  }, [open])

  useEffect(() => {
    if (open && active >= 0) {
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, active, listId])

  function openList() {
    setActive(Math.max(selectedIndex, 0))
    setOpen(true)
  }

  function choose(index: number) {
    onChange(options[index])
    setOpen(false)
    buttonRef.current?.focus()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
        event.preventDefault()
        openList()
      }
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        setActive((current) => Math.min(options.length - 1, current + 1))
        break
      case 'ArrowUp':
        event.preventDefault()
        setActive((current) => Math.max(0, current - 1))
        break
      case 'Home':
        event.preventDefault()
        setActive(0)
        break
      case 'End':
        event.preventDefault()
        setActive(options.length - 1)
        break
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (active >= 0) choose(active)
        break
      case 'Escape':
        event.preventDefault()
        setOpen(false)
        break
      case 'Tab':
        setOpen(false)
        break
    }
  }

  return (
    <div className="question-dropdown" ref={rootRef}>
      <label id={labelId} htmlFor={id} className="question-select-label">{label}</label>
      <button
        id={id}
        ref={buttonRef}
        type="button"
        role="combobox"
        className="question-dropdown-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-labelledby={`${labelId} ${id}`}
        aria-describedby={describedBy}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          if (event.key === ' ') event.preventDefault()
        }}
      >
        <span className={value ? undefined : 'question-dropdown-placeholder'}>{value || placeholder}</span>
        <span className="question-dropdown-caret" aria-hidden="true" />
      </button>
      {open && (
        <div id={listId} role="listbox" aria-labelledby={labelId} className="question-dropdown-list">
          {options.map((option, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/useFocusableInteractive: keyboard use is handled on the combobox button through aria-activedescendant.
            <div
              key={option}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === selectedIndex}
              className={`question-dropdown-option${index === active ? ' is-active' : ''}${index === selectedIndex ? ' is-selected' : ''}`}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              {option}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default QuestionDropdown
