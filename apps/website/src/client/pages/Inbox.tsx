import { useEffect, useRef } from "react";
import { useNavigate, useParams } from "react-router";
import { SkeletonList } from "../components/DashboardKit";
import { InboxDetailView, InboxPanel } from "../components/InboxPanel";
import { LiveActivitiesSection } from "../components/LiveActivities";
import { PAGE_COLUMN } from "../components/SiteChrome";
import { useSession } from "../lib/auth";

/**
 * `/inbox` and `/inbox/:id`. One component for both, so returning from an item
 * keeps the filter and the loaded list instead of refetching the first page.
 *
 * The item fills the column rather than opening beside the list: the body, the
 * timeline and the response guidance are the whole task once you are there, and
 * a phone has no room for two panes anyway.
 */
export function Inbox() {
  const { id } = useParams();
  const { data: session, isPending } = useSession();
  const navigate = useNavigate();
  const listUser = useRef<string | null>(null);

  useEffect(() => {
    if (!id) listUser.current = session?.user.id ?? null;
  }, [id, session?.user.id]);

  useEffect(() => {
    // navigate() can return a promise; the router owns navigation errors.
    if (!isPending && !session) void navigate("/", { replace: true });
  }, [session, isPending, navigate]);

  if (isPending || !session) {
    return (
      <main className={`${PAGE_COLUMN} flex-1 py-10`}>
        <SkeletonList label="Loading your inbox" rowClassName="h-20" rows={4} />
      </main>
    );
  }

  return (
    <main className={`${PAGE_COLUMN} flex-1 ${id ? "pt-6 pb-16" : "pt-10 pb-16"}`}>
      {!id || listUser.current === session.user.id ? (
        <div hidden={Boolean(id)}>
          <InboxPanel active={!id} key={session.user.id} userId={session.user.id}>
            <LiveActivitiesSection />
          </InboxPanel>
        </div>
      ) : null}
      {id ? <InboxDetailView key={session.user.id} id={id} /> : null}
    </main>
  );
}
