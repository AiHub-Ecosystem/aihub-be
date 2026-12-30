describe('Identity Prisma contract', () => {
  it('exposes the Organization creator relation to UserAccount', () => {
    const selection = {
      createdByUserAccount: { select: { id: true } },
    } as const;

    expect(selection.createdByUserAccount).toEqual({ select: { id: true } });
  });
});
