import { appPath } from '../api.ts'

function SiteNav({ current }: { current: 'home' | 'ask' | 'askmerag' | 'trigger' | 'knowledge' | 'legal' }) {
  return (
    <header className="site-header">
      <nav className="site-nav" aria-label="Main navigation">
        <span className="site-logo">
          <svg className="site-logo-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3.5 14.2 9.8 20.5 12l-6.3 2.2L12 20.5l-2.2-6.3L3.5 12l6.3-2.2L12 3.5Z" fill="currentColor" />
          </svg>
          AI Demo
        </span>
        <a href={appPath('')} aria-current={current === 'home' ? 'page' : undefined}>Home</a>
        <a href={appPath('askme')} aria-current={current === 'ask' ? 'page' : undefined}>Ask Me</a>
        <a href={appPath('askmerag')} aria-current={current === 'askmerag' ? 'page' : undefined}>Ask Me w/RAG</a>
        {import.meta.env.DEV && (
          <a href={appPath('trigger')} aria-current={current === 'trigger' ? 'page' : undefined}>Auto Input</a>
        )}
        <a href={appPath('legal')} aria-current={current === 'legal' ? 'page' : undefined}>Legal Verifier</a>
        <a href={appPath('knowledge')} aria-current={current === 'knowledge' ? 'page' : undefined}>RAG Knowledge Base</a>
      </nav>
    </header>
  )
}

export default SiteNav
