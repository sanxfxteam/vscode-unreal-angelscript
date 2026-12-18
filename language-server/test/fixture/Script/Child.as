class UFixtureChild : UFixtureBase
{
    int ChildOnlyCount = 0;

    void Hook() override
    {
        Bump();
    }
};
