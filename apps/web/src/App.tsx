import type { Session, SupabaseClient } from '@supabase/supabase-js'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  auth as defaultAuth,
  client as defaultClient,
  useSession,
  type Auth,
} from './auth.ts'
import { Home, type HomeApi } from './Home.tsx'
import { Library, type LibraryApi } from './Library.tsx'
import { ListPage, type ListApi } from './ListPage.tsx'
import { CookMode, TimerBar } from './CookMode.tsx'
import { offlineCooked } from './cookedQueue.ts'
import { PantryPage, type PantryApi } from './PantryPage.tsx'
import { LocalPage, type LocalApi } from './LocalPage.tsx'
import { SeasonalPage, type SeasonalApi } from './SeasonalPage.tsx'
import {
  loadFavoritePlaces,
  loadLocalPlaces,
  loadLocalPreferences,
  localInputs,
  setFavoritePlace,
  setLocalPreference,
} from './local.ts'
import {
  loadRecipeSwaps,
  loadSwapFit,
  loadSwaps,
  setRecipeSwap,
} from './swaps.ts'
import {
  importPage,
  importRecipe,
  importText,
  removeSaved,
  setTags,
  savedRecipes,
} from './library.ts'
import {
  cookParams,
  drawerOf,
  navigate,
  route,
  useNavigated,
  usePath,
} from './navigation.ts'
import { Browse, type BrowseApi } from './Browse.tsx'
import { clearBrowseCache } from './browseCache.ts'
import { clearPage, pendingPage } from './page.ts'
import { PlanPage, type PlanApi } from './Plan.tsx'
import {
  addToPlan,
  copyPlan,
  isMonday,
  loadPlan,
  addedCosts,
  clearMyPrice,
  saveChoice,
  moveEntry,
  draftWeek,
  planCost,
  setMyPrice,
  recipeFits,
  removeEntry,
  removeEntries,
  updateEntry,
  weekOf,
} from './plan.ts'
import {
  addPlace,
  clearListData,
  loadList,
  places,
  sendOp,
  syncList,
  itemSizes,
  ownItemPrices,
  cachedList,
} from './list.ts'
import { RecipeForm, type RecipeFormApi } from './RecipeForm.tsx'
import { History, type HistoryApi } from './History.tsx'
import { loadSeasonalRecipes, loadSeasons, type Seasons } from './seasons.ts'
import {
  dismissedSuggestions,
  dismissSuggestion,
  keepStaples,
  loadPantry,
  onHandIn,
  pantryCatalog,
  pantryKits,
  pantrySuggestions,
  setPantry,
} from './pantry.ts'
import { addFavorite, recentRecipes, setFavorite } from './favorites.ts'
import {
  cookedEntries,
  cookedSummary,
  cookingHistory,
  markCooked,
  rateCooked,
  undoCooked,
} from './cooked.ts'
import { RecipePage, type RecipePageApi } from './RecipePage.tsx'
import { Feedback, type FeedbackApi } from './Feedback.tsx'
import { sendFeedback } from './feedback.ts'
import { InstallOffer } from './InstallOffer.tsx'
import { identify, replayUrl } from './telemetry.ts'
import { Privacy } from './Privacy.tsx'
import { Link } from './router.tsx'
import { DrawerPanel, Lips, Toaster } from './Shell.tsx'
import { AddRecipeSheet } from './AddRecipe.tsx'
import { openAddSheet, useAddSheetRequests } from './addSheet.ts'
import { ArrowLeft } from 'lucide-react'
import { Settings } from './Settings.tsx'
import { clearShare, pendingShare } from './share.ts'
import { SignIn } from './SignIn.tsx'
import {
  chooseStore,
  deleteMyAccount,
  exportMyData,
  myStore,
  storesNear,
} from './stores.ts'
import { Welcome, type WelcomeApi } from './Welcome.tsx'
import {
  loadPreferences,
  NO_PREFERENCES,
  recipeDetail,
  referenceOptions,
  setMyCuisines,
  readPhotos,
  saveManual,
  sourceNotes,
  savePreferences,
  saveToLibrary,
  searchCatalog,
  searchIngredients,
  type Preferences,
} from './sous.ts'

/** Everything the signed-in pages need; tests pass a fake. */
export type SousApi = LibraryApi &
  RecipePageApi &
  RecipeFormApi &
  WelcomeApi &
  HomeApi &
  ListApi &
  PantryApi &
  PlanApi &
  BrowseApi &
  FeedbackApi &
  HistoryApi &
  LocalApi &
  SeasonalApi & {
    /** Forget the cached seasons: the home zip (the region) may have changed. */
    resetSeasons(): void
  }

/** The real API for a signed-in session: Supabase under the user's
 *  row-level security, and the Sous API for what needs the server. */
function liveApi(db: SupabaseClient, session: Session): SousApi {
  const userId = session.user.id
  // Seasons change by the month, not the minute: loaded once per session (a
  // failure isn't kept, so the next page tries again).
  let seasonsLoad: Promise<Seasons> | null = null
  const seasons = () => {
    seasonsLoad ??= loadSeasons(db).catch((e: unknown) => {
      seasonsLoad = null
      throw e
    })
    return seasonsLoad
  }
  return {
    list: () => savedRecipes(db),
    save: (url) => importRecipe(session, url),
    savePage: (page) => importPage(session, page),
    saveText: (recipe) => importText(session, recipe),
    remove: (id) => removeSaved(db, id),
    recipe: (id) => recipeDetail(db, userId, id),
    saveManual: (input, id) => saveManual(session, input, id),
    readPhotos: (images) => readPhotos(session, images),
    sourceNotes: () => sourceNotes(db, userId),
    preferences: () => loadPreferences(db, userId),
    savePreferences: (p) => savePreferences(db, userId, p),
    options: () => referenceOptions(db),
    setMyCuisines: (recipeId, slugs) => setMyCuisines(db, recipeId, slugs),
    swapsFor: (ids) => loadSwaps(db, ids),
    recipeSwaps: (recipeId) => loadRecipeSwaps(db, recipeId),
    setRecipeSwap: (recipeId, fromId, swapId) =>
      setRecipeSwap(db, userId, recipeId, fromId, swapId),
    swapFit: (recipeId) => loadSwapFit(db, recipeId),
    searchIngredients: (q) => searchIngredients(db, q),
    plan: (week) => loadPlan(db, week),
    addToPlan: (week, id, scale, day) => addToPlan(db, week, id, scale, day),
    updateEntry: (id, patch) => updateEntry(db, id, patch),
    removeEntry: (id) => removeEntry(db, id),
    removeEntries: (ids) => removeEntries(db, ids),
    copyPlan: (from, to) => copyPlan(db, from, to),
    planCost: (week) => planCost(session, week),
    listCost: (week) => planCost(session, week, undefined, true),
    addedCosts: (week, ids) => addedCosts(session, week, ids),
    setMyPrice: (id, store, cents, basis) =>
      setMyPrice(db, id, store, cents, basis),
    clearMyPrice: (id, store) => clearMyPrice(db, id, store),
    saveChoice: (week, key, id) => saveChoice(db, week, key, id),
    // Cooked it, ratings and notes work offline (TYL-120).
    ...offlineCooked(userId, {
      cookedEntries: (ids) => cookedEntries(db, ids),
      markCooked: (meal) => markCooked(db, meal),
      rateCooked: (id, patch) => rateCooked(db, id, patch),
      undoCooked: (id) => undoCooked(db, id),
    }),
    cookedSummary: (id) => cookedSummary(db, id),
    cookingHistory: () => cookingHistory(db),
    addFavorite: (id) => addFavorite(db, id),
    setFavorite: (id, frequency) => setFavorite(db, id, frequency),
    recentRecipes: (week, weeks) => recentRecipes(db, week, weeks),
    moveEntry: (id, week) => moveEntry(db, id, week),
    draftWeek: (week, options) => draftWeek(session, week, options),
    seasons,
    resetSeasons: () => {
      seasonsLoad = null
    },
    favoriteCuisines: () =>
      loadPreferences(db, userId).then((p) => p.favoriteCuisines),
    variety: () => loadPreferences(db, userId).then((p) => p.variety),
    recipeFits: (ids) => recipeFits(db, ids),
    searchCatalog: (q, offset) => searchCatalog(db, q, offset),
    saveToLibrary: (id) => saveToLibrary(db, userId, id),
    setTags: (id, tags) => setTags(db, id, tags),
    setPantry: (ingredientId, status, kind) =>
      setPantry(db, userId, ingredientId, status, kind),
    keepStaples: (ids) => keepStaples(db, userId, ids),
    pantryCatalog: () => pantryCatalog(db),
    pantryKits: () => pantryKits(db),
    pantrySuggestions: () => pantrySuggestions(db),
    dismissedSuggestions: () => dismissedSuggestions(db),
    dismissSuggestion: (id) => dismissSuggestion(db, userId, id),
    onHandIn: (recipeId) => onHandIn(db, recipeId),
    storesNear: (zip) => storesNear(session, zip),
    myStore: () => myStore(session),
    // Choose the user's store; the home zip (the seasons' region) may have
    // changed with it, so the seasons load again.
    chooseStore: async (locationId, zip) => {
      const saved = await chooseStore(session, locationId, zip)
      seasonsLoad = null
      return saved
    },
    exportMyData: () => exportMyData(db),
    deleteMyAccount: () => deleteMyAccount(db),
    syncList: (week, items) => syncList(db, week, items),
    loadList: (week) => loadList(db, week),
    sendListOp: (op) => sendOp(db, op),
    ownItemPrices: (week, items) => ownItemPrices(session, week, items),
    itemSizes: (name) => itemSizes(session, name),
    places: () => places(db, userId),
    addPlace: (name) => addPlace(db, userId, name),
    pantry: () => loadPantry(db),
    localPlaces: () => loadLocalPlaces(db),
    seasonalRecipes: (ids) => loadSeasonalRecipes(db, ids),
    favoritePlaces: () => loadFavoritePlaces(db),
    setFavoritePlace: (id, favorite) =>
      setFavoritePlace(db, userId, id, favorite),
    localPreferences: () => loadLocalPreferences(db),
    setLocalPreference: (id, prefer) =>
      setLocalPreference(db, userId, id, prefer),
    localInputs: (week, ids) => localInputs(db, week, ids),
    sendFeedback: (message, page, kind) =>
      sendFeedback(db, session, {
        message,
        page,
        kind,
        device: navigator.userAgent,
        replayUrl: replayUrl(),
      }),
  }
}

interface Props {
  auth?: Auth | null
  /** Builds the API for a session; tests pass a fake. */
  libraryApi?: (session: Session) => SousApi
}

/** The app: sign-in, then the signed-in pages by address, with first-login
 *  setup (TYL-58) and the privacy page readable either way. */
function App({ auth = defaultAuth, libraryApi }: Props) {
  const session = useSession(auth)
  const path = usePath()
  const [arrivedShare] = useState(pendingShare)
  const [arrivedPage] = useState(pendingPage)
  // A share is offered once, where it arrived: going anywhere in the app,
  // even tapping Week while on "/", means it's been dealt with, so "/" goes
  // back to the week (TYL-118, TYL-140).
  const movedOn = useNavigated()
  const shared = movedOn ? null : arrivedShare
  const sharedPage = movedOn ? null : arrivedPage
  // The Add-a-recipe sheet (TYL-151), from the round add button.
  const [adding, setAdding] = useState(false)
  useAddSheetRequests(useCallback(() => setAdding(true), []))
  const [loaded, setPrefs] = useState<Preferences | null>(null)
  // Whose preferences those are: another account signing in mustn't be
  // routed by them, so they count only for the account they were loaded for.
  const [prefsFor, setPrefsFor] = useState<string | null>(null)

  const api = useMemo(() => {
    if (!session) return null
    if (libraryApi) return libraryApi(session)
    return defaultClient ? liveApi(defaultClient, session) : null
  }, [session, libraryApi])

  // Once signed in, the Library shows the shared link; don't offer it again
  // later. Moving on dismisses it too, signed in or not; until then it's kept
  // through the sign-in round trip.
  useEffect(() => {
    if ((session || movedOn) && arrivedShare) clearShare()
    if ((session || movedOn) && arrivedPage) clearPage()
  }, [session, movedOn, arrivedShare, arrivedPage])

  const userId = session?.user.id ?? null
  // Replays and errors are filed under the account's id (never its email).
  useEffect(() => {
    if (session !== undefined) identify(userId)
  }, [session, userId])

  useEffect(() => {
    if (!api) return
    let live = true
    api.preferences().then(
      (p) => {
        if (!live) return
        setPrefs(p)
        setPrefsFor(userId)
      },
      // Preferences only shape filters; the app works without them. Marked
      // saved, so a failed load doesn't send an existing user to setup.
      () => {
        if (!live) return
        setPrefs({ ...NO_PREFERENCES, saved: true })
        setPrefsFor(userId)
      },
    )
    return () => {
      live = false
    }
  }, [api, userId])

  const prefs = prefsFor === userId ? loaded : null
  const at = route(path)
  const signedIn = !!(auth && session && api)

  // A new user sets up first (TYL-58), unless they came to save a recipe.
  const needsSetup =
    signedIn && prefs !== null && !prefs.saved && !shared && !sharedPage
  useEffect(() => {
    if (needsSetup && at.page !== 'welcome' && at.page !== 'privacy') {
      navigate('/welcome', true)
    }
  }, [needsSetup, at.page])
  // Any date in the address shows the week it falls in.
  const week =
    (at.page === 'plan' || at.page === 'list') && at.week
      ? isMonday(at.week)
        ? at.week
        : weekOf(new Date(`${at.week}T12:00`))
      : weekOf()
  // Drawers over the week (TYL-149): which one this page opens in, and
  // where the lips show (not on full screens like a recipe or settings).
  // A share arriving at "/" shows Recipes there: as its drawer, so the strip
  // goes back to the week (TYL-140).
  const drawer =
    at.page === 'home' && (shared || sharedPage) ? 'recipes' : drawerOf(at.page)
  const showLips =
    signedIn && (drawer !== null || at.page === 'home' || at.page === 'plan')
  // Left to buy on this week's list, from the phone's copy (no request).
  const cached = session ? cachedList(session.user.id, weekOf()) : null
  const toBuy = cached
    ? cached.items.filter((i) => !i.removed && !i.checked).length
    : null

  const pages = signedIn && api && auth && session && (
    <>
      {at.page === 'home' && !shared && !sharedPage && <Home api={api} />}
      {(at.page === 'library' ||
        (at.page === 'home' && (shared || sharedPage))) && (
        <Library
          api={api}
          shared={shared}
          sharedPage={sharedPage}
          myDiets={prefs?.diets ?? []}
          onboarded={prefs === null || prefs.saved}
        />
      )}
      {at.page === 'cook' && (
        <CookMode
          key={at.id}
          api={api}
          id={at.id}
          {...cookParams(window.location.search)}
        />
      )}
      {at.page === 'recipe' && <RecipePage key={at.id} id={at.id} api={api} />}
      {at.page === 'new' && <RecipeForm api={api} />}
      {at.page === 'edit' && (
        <RecipeForm key={at.id} api={api} recipeId={at.id} />
      )}
      {at.page === 'browse' && <Browse api={api} />}
      {at.page === 'plan' && <PlanPage key={week} api={api} week={week} />}
      {at.page === 'list' && (
        <ListPage key={week} api={api} week={week} user={session.user.id} />
      )}
      {at.page === 'pantry' && (
        <PantryPage api={api} prefs={prefs ?? undefined} />
      )}
      {at.page === 'history' && <History api={api} />}
      {at.page === 'seasonal' && (
        <>
          <Link to="/browse" className="back">
            <ArrowLeft size={18} strokeWidth={2.75} aria-hidden="true" />
            Find
          </Link>
          {/* Per account: another one signing in starts it afresh. */}
          <SeasonalPage key={session.user.id} api={api} />
        </>
      )}
      {at.page === 'local' && (
        <>
          <Link to="/" className="back">
            <ArrowLeft size={18} strokeWidth={2.75} aria-hidden="true" />
            This week
          </Link>
          <LocalPage key={session.user.id} api={api} />
        </>
      )}
      {at.page === 'settings' && (
        <>
          <Link to="/" className="back">
            <ArrowLeft size={18} strokeWidth={2.75} aria-hidden="true" />
            This week
          </Link>
          <Settings
            api={api}
            email={session.user.email}
            onSaved={(p) => {
              clearBrowseCache() // Find's ranking depends on preferences
              api.resetSeasons() // the home zip decides the region's seasons
              setPrefs(p)
            }}
            onSignOut={() => {
              clearListData() // someone else may sign in on this phone
              void auth.signOut()
            }}
            onDeleted={() => {
              clearListData()
              void auth.signOut()
              navigate('/', true)
            }}
          />
        </>
      )}
      {at.page === 'welcome' && !prefs && (
        <p className="card muted">Loading…</p>
      )}
      {at.page === 'welcome' && prefs && (
        <Welcome
          api={api}
          initial={prefs}
          onDone={(p) => {
            clearBrowseCache()
            api.resetSeasons() // the home zip decides the region's seasons
            setPrefs(p)
            navigate('/', true)
          }}
        />
      )}
    </>
  )

  return (
    <main
      className={drawer && signedIn ? 'app in-drawer' : 'app'}
      aria-busy={session === undefined}
    >
      {!signedIn && (
        <header className="app-header">
          <h1>Sous</h1>
          <p>Plan the week. Shop the deals.</p>
        </header>
      )}
      <Toaster />
      {at.page !== 'welcome' && at.page !== 'privacy' && (
        <InstallOffer signedIn={signedIn} />
      )}
      {!auth && (
        <p className="error" role="alert">
          Sign-in isn't set up: add VITE_SUPABASE_URL and
          VITE_SUPABASE_ANON_KEY.
        </p>
      )}
      {at.page === 'privacy' && <Privacy signedIn={signedIn} />}
      {auth && session === null && at.page !== 'privacy' && (
        <>
          {(shared || sharedPage) && (
            <p className="card muted">Sign in to save the recipe you shared.</p>
          )}
          <SignIn auth={auth} />
        </>
      )}
      {drawer && signedIn ? (
        <DrawerPanel>{pages}</DrawerPanel>
      ) : (
        signedIn && (
          <div className="screen" key={at.page}>
            {pages}
          </div>
        )
      )}
      {signedIn && api && (
        <>
          {/* Timers keep running on every page (TYL-75). */}
          <TimerBar />
          {at.page !== 'welcome' && <Feedback api={api} page={path} />}
        </>
      )}
      {showLips && <Lips open={drawer} toBuy={toBuy} onAdd={openAddSheet} />}
      {adding && api && (
        <AddRecipeSheet api={api} onClose={() => setAdding(false)} />
      )}
    </main>
  )
}

export default App
