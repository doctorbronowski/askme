import { lazy, Suspense } from 'react'
import { appPath, currentRoute } from './api.ts'
import AskAwayPage from './components/AskAwayPage.tsx'
import AskMeRagPage from './components/AskMeRagPage.tsx'
import KnowledgePage from './components/KnowledgePage.tsx'
import SiteNav from './components/SiteNav.tsx'
import TriggerPage from './components/TriggerPage.tsx'
import './App.css'

const LegalPage = lazy(() => import('./components/LegalPage.tsx'))

function Dashboard() {
  return (
    <main className="dashboard-page">
      <SiteNav current="home" />
      <section className="dashboard-content" aria-label="Projects">
        <section className="project-list" aria-label="Projects">
          <a className="project-card" href={appPath('askme')}>
            <span className="project-icon" aria-hidden="true">
              ?
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Ask A Question Demo</span>
              <span className="project-description">
                Ask a question, get an answer, and follow the conversation wherever it goes.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          <a className="project-card" href={appPath('askmerag')}>
            <span className="project-icon" aria-hidden="true">
              ⇄
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Ask Me w/RAG</span>
              <span className="project-description">
                Pick a prepared question and compare answers with and without the RAG knowledge base.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          {import.meta.env.DEV && (
          <a className="project-card" href={appPath('trigger')}>
            <span className="project-icon trigger-project-icon" aria-hidden="true">
              ↗
            </span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                READY TO EXPLORE
              </span>
              <span className="project-title">Auto Input Demo</span>
              <span className="project-description">
                Choose a button to ask a preset question and get a fresh answer.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">
              ↗
            </span>
          </a>
          )}
          <a className="project-card" href={appPath('legal')}>
            <span className="project-icon" aria-hidden="true">§</span>
            <span className="project-copy">
              <span className="project-status"><span className="local-dot" aria-hidden="true" />LEGAL VERIFICATION</span>
              <span className="project-title">Legal Citation Verifier</span>
              <span className="project-description">Compare legal claims against model knowledge, local opinions, and CourtListener citation checks.</span>
            </span>
            <span className="project-arrow" aria-hidden="true">↗</span>
          </a>
          <a className="project-card" href={appPath('knowledge')}>
            <span className="project-icon" aria-hidden="true">+</span>
            <span className="project-copy">
              <span className="project-status">
                <span className="local-dot" aria-hidden="true" />
                LOCAL KNOWLEDGE
              </span>
              <span className="project-title">RAG Knowledge Base</span>
              <span className="project-description">
                Add and manage the articles Ask Me can use for grounded answers.
              </span>
            </span>
            <span className="project-arrow" aria-hidden="true">↗</span>
          </a>
        </section>

      </section>
    </main>
  )
}

function App() {
  const path = currentRoute()

  if (path === '/askme') {
    return <AskAwayPage />
  }

  if (path === '/askmerag') {
    return <AskMeRagPage />
  }

  if (path === '/trigger') {
    return <TriggerPage />
  }

  if (path === '/knowledge') {
    return <KnowledgePage />
  }

  if (path === '/legal') {
    return <Suspense fallback={<p role="status">Loading legal verifier...</p>}><LegalPage /></Suspense>
  }

  return <Dashboard />
}

export default App
