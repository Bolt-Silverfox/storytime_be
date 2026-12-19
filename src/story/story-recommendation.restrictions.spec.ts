import { NotFoundException } from '@nestjs/common';
import { StoryRecommendationService } from './story-recommendation.service';
import { PrismaStoryCoreRepository } from './repositories/prisma-story-core.repository';

const story = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  title: 'T',
  textContent: 'draft text',
  isPublished: true,
  isDeleted: false,
  ...over,
});

describe('story restrictions and drafts', () => {
  const build = (found: ReturnType<typeof story> | null) => {
    const core = {
      findKidById: jest.fn().mockResolvedValue({ id: 'k1', parentId: 'u1' }),
      findStoryById: jest.fn().mockResolvedValue(found),
      restrictStory: jest.fn().mockResolvedValue({ id: 'r1' }),
    };
    return {
      core,
      svc: new StoryRecommendationService(core as never, {} as never),
    };
  };
  const dto = { kidId: 'k1', storyId: 's1', userId: 'u1', reason: 'r' };

  it('restricts a published story', async () => {
    const { core, svc } = build(story());
    await expect(svc.restrictStory(dto)).resolves.toEqual({ id: 'r1' });
    expect(core.restrictStory).toHaveBeenCalledWith('k1', 's1', 'u1', 'r');
  });

  it('answers 404 for a known draft id and writes no restriction', async () => {
    const { core, svc } = build(story({ isPublished: false }));
    await expect(svc.restrictStory(dto)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(core.restrictStory).not.toHaveBeenCalled();
  });

  it('lists only restrictions whose story is published', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const repo = new PrismaStoryCoreRepository({
      restrictedStory: { findMany },
    } as never);
    await repo.findRestrictedStories('k1');
    expect(findMany.mock.calls[0][0].where).toEqual({
      kidId: 'k1',
      story: { isPublished: true },
    });
  });
});
