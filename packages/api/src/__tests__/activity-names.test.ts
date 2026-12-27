import { fillMissingNames, type EventNames } from '../activity-names'

test('historical hands resolve missing names only, without exposing account fields', async () => {
  const lookup = jest
    .fn()
    .mockResolvedValue({ results: [{ id: 'b', username: 'Bob', email: 'private' }] })
  const bind = jest.fn().mockReturnValue({ all: lookup })
  const db = { prepare: () => ({ bind }) } as unknown as D1Database
  const hands = [{ players: [{ id: 'a', username: 'Old name' }, { id: 'b' }, { id: 'deleted' }] }]
  const event: EventNames = { entrants: ['b'], finishes: [{ playerId: 'b' }] }
  await fillMissingNames(db, hands, [event])
  expect(bind).toHaveBeenCalledWith('["b","deleted"]')
  expect(hands[0]?.players).toEqual([
    { id: 'a', username: 'Old name' },
    { id: 'b', username: 'Bob' },
    { id: 'deleted' },
  ])
  expect(event.entrantDetails).toEqual([{ id: 'b', username: 'Bob' }])
  expect(event.finishes).toEqual([{ playerId: 'b', username: 'Bob' }])
  await fillMissingNames(db, [], [event])
  expect(lookup).toHaveBeenCalledTimes(1)
})
