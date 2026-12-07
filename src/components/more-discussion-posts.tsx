import { Button } from '@/components/ui/ui';
import type { useSharedDiscussions } from '@/lib/shared-discussions';

type PostPages = Pick<
  ReturnType<typeof useSharedDiscussions>,
  'hasMorePosts' | 'loadingMorePosts' | 'loadMorePosts' | 'morePostsLabel'
>;

export function MoreDiscussionPosts({ discussion }: { discussion: PostPages }) {
  if (!discussion.hasMorePosts) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      disabled={discussion.loadingMorePosts}
      onClick={() => void discussion.loadMorePosts()}
    >
      {discussion.loadingMorePosts ? '正在載入投稿…' : discussion.morePostsLabel}
    </Button>
  );
}
